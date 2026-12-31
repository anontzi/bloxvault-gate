// Do real swap routes fit? The account lists and data below are Jupiter's answers (api.jup.ag/swap/v2/build,
// maxAccounts=20, 31 December 2026) for a vault as taker. A program that accepts anything stands in for Jupiter,
// so this checks size, account limits and the vault's signature, not the swap itself.
// Build first: npm run build:lean && npm run build:program && npm run build:noop
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
  getAddressEncoder, getBase64EncodedWireTransaction, AccountRole,
} from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { giveBurnToken } from './burn.mjs'
import { prepareOpen } from './open.mjs'
import { LEAN_TEST_ID as lean } from './lean-id.mjs'

const file = p => new URL(p, import.meta.url).pathname
const SOL = 1_000_000_000n
const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const KNOWN = {
  JUP: JUPITER, Tok: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', Sys: gate.SYSTEM_PROGRAM,
  Ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', Rent: 'SysvarRent111111111111111111111111111111111',
  Ixs: 'Sysvar1nstructions1111111111111111111111111',
}
// V is the vault, a `+` marks a writable account, any other name is a market account.
const ROUTES = {
  'USDC to SOL': {
    accounts: 'V BWfy+ Da4a+ EPj So1 Tok Tok JUP D8cy JUP BiSo V 8FnX+ ATRs+ 2Y7H+ Da4a+ BWfy+ Tok Tok So1 EPj Ixs J1to JUP 4cG3 9mYE',
    data: 'u2T6zDHErxSAlpgAAAAAAM8mJgoAAAAALAEAAAAAAQAAAM0AECcAAQ==',
  },
  'SOL to BONK': {
    accounts: 'V Da4a+ CL8a+ So1 Dez Tok Tok JUP D8cy JUP BSwp 2QWN GBmz+ Dez So1 DBW3+ An9r+ CL8a+ Da4a+ V+ 8bjs+ 61Cj+ BUX7+ 8Nya Sys Tok Ata Rent',
    data: 'u2T6zDHErxQA4fUFAAAAABYiAABIAAAALAEAAAAAAQAAABcAECcAAQ==',
  },
}

test('real route shapes go through the vault', async () => {
  const svm = new LiteSVM()
  const executor = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(lean, file('../lean/build/gate.so'))
  // Filled with junk on purpose: the program zeroes it before every use.
  const scratch = (await generateKeyPairSigner()).address
  svm.setAccount({ address: scratch, data: new Uint8Array(gate.SCRATCH_LEN).fill(255), executable: false, lamports: lamports(1_000_000_000n), programAddress: lean, space: BigInt(gate.SCRATCH_LEN) })
  svm.addProgramFromFile(executor, file('../program/target/deploy/bloxvault_gate.so'))
  svm.warpToSlot(10n)
  const [relayer, vaultKey, stateKey] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))
  const state = stateKey.address, network = gate.NETWORK.devnet, mldsa = gate.newKey(new Uint8Array(32).fill(7))
  const { authority, done, pq } = await gate.addresses(executor, state)
  svm.airdrop(relayer.address, lamports(100n * SOL)); svm.airdrop(authority, lamports(SOL))

  let size
  const send = async ixs => {
    const tx = await signTransactionMessageWithSigners(pipe(
      createTransactionMessage({ version: 1 }),
      m => setTransactionMessageFeePayerSigner(relayer, m),
      m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
      m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 4_000_000 }, m),
      m => appendTransactionMessageInstructions(ixs, m)))
    size = Buffer.from(getBase64EncodedWireTransaction(tx), 'base64').length
    const res = svm.sendTransaction(tx)
    svm.expireBlockhash()
    assert.ok(!(res instanceof FailedTransactionMetadata), res instanceof FailedTransactionMetadata ? String(res.err()) + res.meta().logs().join('\n') : '')
    return Number(res.computeUnitsConsumed())
  }

  const create = new Uint8Array(52); const v = new DataView(create.buffer)
  v.setBigUint64(4, SOL, true); v.setBigUint64(12, BigInt(gate.STATE_LEN), true); create.set(getAddressEncoder().encode(lean), 20)
  await send([
    { programAddress: gate.SYSTEM_PROGRAM, data: create, accounts: [relayer, stateKey].map(s => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })) },
    gate.initIx({ lean, state: stateKey, vaultKey, network, mldsaPublicKey: mldsa.publicKey })])
  for (let i = 0; i < gate.PREPARE_STEPS; i++) await send([gate.prepareIx({ lean, state, scratch })])
  await send([gate.openIx({ executor, payer: relayer, state, done, ...await prepareOpen(svm, { executor, state, authority }) })])
  // From here on a program that accepts anything sits at Jupiter's address: only the shape of each route is tested.
  svm.addProgramFromFile(JUPITER, file('./noop/target/deploy/noop.so'))

  const burn = await giveBurnToken(svm, authority)
  const keys = { V: authority, ...KNOWN }
  for (const [name, route] of Object.entries(ROUTES)) {
    const accounts = []
    for (const [i, entry] of route.accounts.split(' ').entries()) {
      const key = entry.replace('+', '')
      keys[key] ??= (await generateKeyPairSigner()).address
      accounts.push({ address: keys[key], signer: i === 0, writable: entry.endsWith('+') })
    }
    const action = { program: JUPITER, accounts, data: Uint8Array.from(Buffer.from(route.data, 'base64')) }
    const nonce = gate.nextNonce(Uint8Array.from(svm.getAccount(state).data))
    const order = gate.orderHash({ network, lean, state, nonce, expiry: 1000n, action })
    await send([gate.approveIx({ lean, scratch, state, vaultKey, expiry: 1000n, action, signature: gate.signOrder(order, mldsa.secretKey) })])
    const cu = await send([gate.executeIx({ executor, relayer, state, done, authority, pq, burn, action })])
    console.log(`  ${name}: ${accounts.length} accounts listed, execute ${size} of 4096 bytes, ${cu} CU without the swap`)
  }
})
