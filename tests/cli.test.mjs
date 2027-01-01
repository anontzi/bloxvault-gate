// The terminal tool, command by command, against the real programs in LiteSVM.
// Build first: npm run build:lean && npm run build:program && npm run build:standin
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import { generateKeyPairSigner, getProgramDerivedAddress, lamports, getAddressEncoder, getAddressDecoder, getTransactionDecoder, getBase64Encoder, getCompiledTransactionMessageDecoder } from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { keysFromSeed, createVaultEngine, ataOf } from '../sdk/vault3.mjs'
import { makeRelayer } from '../relayer/core.mjs'
import { makeWatcher } from '../relayer/watch.mjs'
import { decodePost, encodePost } from '../sdk/yard.mjs'
import { run as tool, MAINNET, lockSeed, unlockSeed } from '../tools/bloxvault.mjs'
import { seedToWords, wordsToSeed } from '../tools/words.mjs'
import { giveBurnToken, BURN, ONE } from './burn.mjs'
import { prepareOpen, BOUGHT } from './open.mjs'
import { LEAN_TEST_ID as lean, GUARD_TEST_ID as guard, BURN_TEST_MINT } from './lean-id.mjs'

const file = p => new URL(p, import.meta.url).pathname
const SOL = 1_000_000_000n, enc = getAddressEncoder(), dec = getAddressDecoder()
const posts = [], logs = []
// The yard on Edgenet, stood in for by a list.
const yard = { async post(seed, text) { posts.push({ tx: 'post' + posts.length, time: 0, text }); return 'post' + (posts.length - 1) }, async read() { return [...posts].reverse() } }
/** Post to the yard, then let one watcher pass run it. */
const viaYard = async order => { const p = await order; const ran = await watch(); assert.equal(ran.length, 1, logs.join('\n')); return p }
let quote, config, svm, watch, executor, engine, keys, relayerKey, prepared, TOKEN, poolAuth, poolSol, poolTok
const RENT = 2_039_280n
function putMint(a, decimals) {
  const d = new Uint8Array(82); d[44] = decimals; d[45] = 1
  svm.setAccount({ address: a, data: d, executable: false, lamports: lamports(SOL), programAddress: gate.TOKEN_PROGRAM, space: 82n })
}
function putToken(a, mint, owner, amount, native) {
  const d = new Uint8Array(165), v = new DataView(d.buffer)
  d.set(enc.encode(mint), 0); d.set(enc.encode(owner), 32); v.setBigUint64(64, amount, true); d[108] = 1
  if (native) { v.setUint32(109, 1, true); v.setBigUint64(113, RENT, true) }
  svm.setAccount({ address: a, data: d, executable: false, lamports: lamports(RENT + (native ? amount : 0n)), programAddress: gate.TOKEN_PROGRAM, space: 165n })
}
// The stand-in as a swap venue: 1 SOL = 100 TOKEN, both ways.
async function route({ inputMint, outputMint, amount, taker }) {
  const solIn = inputMint === gate.WSOL, got = solIn ? BigInt(amount) / 10n : BigInt(amount) * 10n
  const from = await ataOf(taker, inputMint, gate.TOKEN_PROGRAM), to = await ataOf(taker, outputMint, gate.TOKEN_PROGRAM)
  const data = new Uint8Array(16), v = new DataView(data.buffer)
  v.setBigUint64(0, BigInt(amount), true); v.setBigUint64(8, got, true)
  const a = (pubkey, isWritable, isSigner = false) => ({ pubkey, isWritable, isSigner })
  return { outAmount: String(got), otherAmountThreshold: String(got), routePlan: [{ swapInfo: { label: 'stand-in' } }],
    swapInstruction: { programId: gate.JUPITER, data: Buffer.from(data).toString('base64'),
      accounts: [a(taker, false, true), a(from, true), a(solIn ? poolSol : poolTok, true), a(solIn ? poolTok : poolSol, true), a(to, true), a(poolAuth, false), a(gate.TOKEN_PROGRAM, false)] } }
}
const bal = k => svm.getBalance(k) ?? 0n
const decode = w => getTransactionDecoder().decode(getBase64Encoder().encode(w))
const seen = new Set()
const account = a => { const x = svm.getAccount(a); return !x || x.exists === false ? null : { data: Uint8Array.from(x.data), owner: x.programAddress, lamports: x.lamports } }
function run(wire) {
  const tx = decode(wire)
  const r = svm.sendTransaction(tx)
  svm.expireBlockhash()
  if (r instanceof FailedTransactionMetadata) throw new Error(r.meta().logs().join('\n'))
  for (const a of getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts) seen.add(a)
}
const chain = {
  async account(a) { return account(a) },
  async rent(size) { return svm.minimumBalanceForRentExemption(BigInt(size)) },
  async used(a) { return seen.has(a) },
  async slot() { return svm.getClock().slot },
  async blockhash() { return { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n } },
  async send(w) { run(w) },
  async tokens(owner) {
    return [...seen].flatMap(a => {
      const x = account(a)
      if (!x || x.owner !== gate.TOKEN_PROGRAM || x.data.length !== 165 || dec.decode(x.data.slice(32, 64)) !== owner) return []
      return [{ account: a, mint: dec.decode(x.data.slice(0, 32)), amount: new DataView(x.data.buffer).getBigUint64(64, true) }]
    })
  },
  async simulate(w) { const r = svm.simulateTransaction(decode(w)); return r instanceof FailedTransactionMetadata ? { ok: false, why: r.meta().logs().join('\n') } : { ok: true } },
}

before(async () => {
  svm = new LiteSVM()
  executor = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(lean, file('../lean/build/gate.so'))
  svm.addProgramFromFile(guard, file('../lean/build/guard.so'))
  svm.addProgramFromFile(executor, file('../program/target/deploy/bloxvault_gate.so'))
  const scratch = (await generateKeyPairSigner()).address
  svm.setAccount({ address: scratch, data: new Uint8Array(gate.SCRATCH_LEN), executable: false, lamports: lamports(SOL), programAddress: lean, space: BigInt(gate.SCRATCH_LEN) })
  svm.warpToSlot(10n)
  // Wrapped SOL's mint exists on a real network.
  const wsolMint = new Uint8Array(82); wsolMint[44] = 9; wsolMint[45] = 1
  svm.setAccount({ address: gate.WSOL, data: wsolMint, executable: false, lamports: lamports(SOL), programAddress: gate.TOKEN_PROGRAM, space: 82n })
  relayerKey = await generateKeyPairSigner()
  svm.airdrop(relayerKey.address, lamports(SOL))
  keys = await keysFromSeed(new Uint8Array(32).fill(5))
  config = { network: 'devnet', lean, executor, guard, scratch, burnMint: BURN_TEST_MINT, relayer: relayerKey.address, pool: null }
  const relayer = makeRelayer({ chain, signer: relayerKey, lean, executor })
  quote = async q => {
    if (q.taker !== prepared.buyer) return route(q)
    // The stand-in at Jupiter's address, in the shape of Jupiter's build answer.
    const { swap } = prepared
    return { outAmount: String(BOUGHT), otherAmountThreshold: String(BOUGHT), swapInstruction: { programId: gate.JUPITER, data: Buffer.from(swap.data).toString('base64'), accounts: swap.accounts.map(a => ({ pubkey: a.address, isSigner: !!a.signer, isWritable: !!a.writable })) } }
  }
  engine = createVaultEngine({ config, chain, quote, yard })
  watch = makeWatcher({ yard, relayer, chain, signer: relayerKey, network: 'devnet', lean, executor, guard, burnMint: BURN_TEST_MINT, wait: 0, log: m => logs.push(m) })
  // The test pool and the accounts the stand-in swap names.
  const vault = await engine.find(keys)
  prepared = await prepareOpen(svm, { executor, state: vault.state, authority: vault.authority })
  config.pool = prepared.pool
  // Accounts the engine creates itself must not be there yet.
  for (const a of [prepared.burn.account, prepared.passing, prepared.wsol]) svm.setAccount({ address: a, data: new Uint8Array(0), executable: false, lamports: lamports(0n), programAddress: gate.SYSTEM_PROGRAM, space: 0n })
  await giveBurnToken(svm, vault.authority, 0n)
  TOKEN = (await generateKeyPairSigner()).address
  poolAuth = (await getProgramDerivedAddress({ programAddress: gate.JUPITER, seeds: ['pool'] }))[0]
  poolSol = (await generateKeyPairSigner()).address; poolTok = (await generateKeyPairSigner()).address
  putMint(TOKEN, 6)
  putToken(poolSol, gate.WSOL, poolAuth, 5n * SOL, true)
  putToken(poolTok, TOKEN, poolAuth, 1_000_000_000_000n)
  svm.setAccount({ address: prepared.burn.account, data: new Uint8Array(0), executable: false, lamports: lamports(0n), programAddress: gate.SYSTEM_PROGRAM, space: 0n })
})

const SEED = new Uint8Array(32).fill(5)
let out = [], answer = 'yes'
const cli = async (...argv) => { out = []; await tool(argv, { ask: async () => answer, say: s => out.push(String(s)), env: { BLOXVAULT_HOME: '/nonexistent' }, deps: { chain, quote, config: { ...config, feeProgram: MAINNET.feeProgram, platform: MAINNET.platform }, seed: async () => SEED } }); return out.join('\n') }

test('vault commands: create, status, send, swap, and "no" sends nothing', async () => {
  assert.match(await cli('status'), /not made yet/)
  assert.match(await cli('create'), /Send at least .* more SOL/)
  svm.airdrop(keys.vaultKey.address, lamports(SOL / 5n))
  assert.match(await cli('create'), /Vault made/)
  const vault = await engine.find(keys)
  svm.airdrop(vault.authority, lamports(2n * SOL))
  assert.match(await cli('status'), /Vault address/)
  const to = (await generateKeyPairSigner()).address
  answer = 'no'
  await assert.rejects(cli('send', 'sol', '0.25', to), /nothing was sent/)
  assert.equal(bal(to), 0n)
  answer = 'yes'
  assert.match(await cli('send', 'sol', '0.25', to), /69 BBLX burned[\s\S]*Done:/)
  assert.equal(bal(to), SOL / 4n)
  seen.add(await ataOf(vault.authority, TOKEN, gate.TOKEN_PROGRAM))
  assert.match(await cli('swap', 'sol', TOKEN, '1'), /You get about +100 [\s\S]*Done:/)
  assert.match(await cli('status'), new RegExp(TOKEN + ' +100'))
})

test('bad input stops before anything is signed', async () => {
  await assert.rejects(cli('send', 'sol', '1,5', keys.vaultKey.address), /not an amount/)
  await assert.rejects(cli('send', 'sol', '1', 'nope'), /not a Solana address/)
  await assert.rejects(cli('bridge', '5', '0x123'), /not an EVM address/)
  await assert.rejects(cli('perps', 'long', '5', '2'), /at least 10 USDC/)
  await assert.rejects(cli('launch', '--name', 'x', '--ticker', 'X', '--image', 'a.gif'), /png, jpg or webp/)
  await assert.rejects(cli('dance'), /unknown command/)
})

test('fees with nothing waiting sends nothing', async () => {
  const mint = (await generateKeyPairSigner()).address
  assert.match(await cli('fees', mint), /No fees waiting/)
  assert.match(await cli('fees'), /No coin launched|share waiting/)
})

test('the 24 words and the password file give back the same seed', () => {
  assert.deepEqual(wordsToSeed(seedToWords(SEED).join(' ')), SEED)
  const box = lockSeed(SEED, 'test-password-123')
  assert.deepEqual(unlockSeed(box, 'test-password-123'), SEED)
  assert.throws(() => unlockSeed(box, 'test-password-124'), /wrong password/)
})
