// The relayer against the real programs in LiteSVM: what it carries out, and every way of making it pay.
// Build first: npm run build:lean && npm run build:program && npm run build:standin
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
  getAddressEncoder, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, AccountRole,
} from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { relayedTransaction, relayerSigner, createAtaIx } from '../sdk/client.mjs'
import { makeRelayer } from '../relayer/core.mjs'
import { giveBurnToken } from './burn.mjs'
import { prepareOpen } from './open.mjs'
import { LEAN_TEST_ID as lean, GUARD_TEST_ID as guard } from './lean-id.mjs'

const file = p => new URL(p, import.meta.url).pathname
const SOL = 1_000_000_000n, FEE = 3_000_000n, network = gate.NETWORK.devnet
const enc = getAddressEncoder()
let svm, executor, payer, vaultKey, stateKey, state, authority, done, pq, burn, scratch, mldsa, key, relayer

async function send(ixs) {
  const tx = await signTransactionMessageWithSigners(pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(payer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 4_000_000 }, m),
    m => appendTransactionMessageInstructions(ixs, m)))
  const res = svm.sendTransaction(tx)
  svm.expireBlockhash()
  assert.ok(!(res instanceof FailedTransactionMetadata), res instanceof FailedTransactionMetadata ? res.meta().logs().join('\n') : '')
}
const bal = k => svm.getBalance(k) ?? 0n
const decode = wire => getTransactionDecoder().decode(getBase64Encoder().encode(wire))
const chain = {
  async account(a) { const x = svm.getAccount(a); return x?.exists === false || !x?.data ? null : { data: Uint8Array.from(x.data), owner: x.programAddress, lamports: x.lamports } },
  async rent(size) { return svm.minimumBalanceForRentExemption(BigInt(size)) },
  async simulate(wire) { const r = svm.simulateTransaction(decode(wire)); return r instanceof FailedTransactionMetadata ? { ok: false, why: r.meta().logs().join('\n') } : { ok: true } },
  async send(wire) { const r = svm.sendTransaction(decode(wire)); svm.expireBlockhash(); assert.ok(!(r instanceof FailedTransactionMetadata)); return { signature: 'local' } },
}
const solSend = (dest, amount) => {
  const d = new Uint8Array(12), v = new DataView(d.buffer); v.setUint32(0, 2, true); v.setBigUint64(4, amount, true)
  return { program: gate.SYSTEM_PROGRAM, data: d, accounts: [{ address: authority, signer: true, writable: true }, { address: dest, writable: true }] }
}
const approval = (action, fee = FEE, by = vaultKey) => gate.approveIx({ lean, scratch, state, vaultKey: by, expiry: 1000n, fee, action,
  signature: gate.signOrder(gate.orderHash({ network, lean, state, nonce: gate.nextNonce(Uint8Array.from(svm.getAccount(state).data)), expiry: 1000n, fee, action }), mldsa.secretKey) })
const execute = (action, by = relayer) => gate.executeIx({ executor, relayer: by, state, done, authority, pq, burn, action })
const wire = (instructions, by = relayer) => relayedTransaction({ relayer: by, blockhash: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, instructions })
const dest = async () => (await generateKeyPairSigner()).address
const refused = async (w, why) => {
  const before = [bal(key.address), bal(authority)]
  await assert.rejects(async () => service.relay(await w), why)
  assert.deepEqual([bal(key.address), bal(authority)], before)
}
let service

before(async () => {
  svm = new LiteSVM()
  executor = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(lean, file('../lean/build/gate.so'))
  svm.addProgramFromFile(guard, file('../lean/build/guard.so'))
  svm.addProgramFromFile(executor, file('../program/target/deploy/bloxvault_gate.so'))
  scratch = (await generateKeyPairSigner()).address
  svm.setAccount({ address: scratch, data: new Uint8Array(gate.SCRATCH_LEN), executable: false, lamports: lamports(SOL), programAddress: lean, space: BigInt(gate.SCRATCH_LEN) })
  ;[payer, vaultKey, stateKey, key] = await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()))
  state = stateKey.address
  relayer = relayerSigner(key.address)
  svm.airdrop(payer.address, lamports(100n * SOL))
  svm.airdrop(key.address, lamports(SOL))
  mldsa = gate.newKey(new Uint8Array(32).fill(9))
  svm.warpToSlot(10n)
  ;({ authority, done, pq } = await gate.addresses(executor, state))
  const create = new Uint8Array(52), v = new DataView(create.buffer)
  v.setBigUint64(4, SOL, true); v.setBigUint64(12, BigInt(gate.STATE_LEN), true); create.set(enc.encode(lean), 20)
  await send([{ programAddress: gate.SYSTEM_PROGRAM, data: create, accounts: [payer, stateKey].map(s => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })) },
    gate.initIx({ lean, state: stateKey, vaultKey, network, mldsaPublicKey: mldsa.publicKey })])
  for (let i = 0; i < gate.PREPARE_STEPS; i++) await send([gate.prepareIx({ lean, state, scratch })])
  const open = await prepareOpen(svm, { executor, state, authority })
  await send([gate.openIx({ executor, payer, state, done, ...open })])
  burn = await giveBurnToken(svm, authority)
  svm.airdrop(authority, lamports(5n * SOL))
  service = makeRelayer({ chain, signer: key, lean, executor })
})

test('approval and order in one transaction; the relayer is paid', async () => {
  const to = await dest(), action = solSend(to, SOL / 10n), before = bal(key.address)
  await service.relay(await wire([approval(action), execute(action)]))
  assert.equal(bal(to), SOL / 10n)
  assert.ok(bal(key.address) >= before + FEE - 10_000n)
})

test('an order approved earlier by the owner is carried out on its own', async () => {
  const to = await dest(), action = solSend(to, SOL / 10n)
  await send([approval(action)])
  await service.relay(await wire([execute(action)]))
  assert.equal(bal(to), SOL / 10n)
  await refused(wire([execute(action)]), /refused on chain|no approved order/)
})

test('a fee under the cost is refused', async () => {
  const action = solSend(await dest(), 1000n)
  await refused(wire([approval(action, 1000n), execute(action)]), /needs at least/)
})

test('a new token account has to be covered by the fee', async () => {
  const owner = await dest(), account = await dest(), action = solSend(await dest(), SOL / 100n)
  const ata = createAtaIx({ payer: relayer, owner, mint: burn.mint, account, tokenProgram: gate.TOKEN_PROGRAM })
  await refused(wire([approval(action, 200_000n), ata, execute(action)]), /needs at least/)
})

test('the relayer can not be made to pay or sign for anything else', async () => {
  const to = await dest(), action = solSend(to, 1000n)
  const drain = () => { const d = new Uint8Array(12), v = new DataView(d.buffer); v.setUint32(0, 2, true); v.setBigUint64(4, SOL / 2n, true)
    return { programAddress: gate.SYSTEM_PROGRAM, data: d, accounts: [{ address: key.address, role: AccountRole.WRITABLE_SIGNER, signer: relayer }, { address: to, role: AccountRole.WRITABLE }] } }
  await refused(wire([approval(action), execute(action), drain()]), /only an approval/)
  await refused(wire([drain()]), /only an approval/)
  await refused(wire([approval(action)]), /no order/)
  await refused(wire([approval(action), execute(action), execute(action)]), /only an approval/)
  await refused(wire([approval(action), execute(solSend(key.address, 1000n))]), /can not be used as an account/)
  await refused(wire([approval(action), execute(action, payer)], payer), /fee payer/)
  await refused('AAAA', /version 1/)
})

test('a forged approval or a changed order never reaches the chain', async () => {
  const action = solSend(await dest(), 1000n), thief = await generateKeyPairSigner()
  await refused(wire([approval(action, FEE, thief), execute(action)]), /refused on chain/)
  await refused(wire([approval(action), execute(solSend(await dest(), 1000n))]), /refused on chain/)
})
