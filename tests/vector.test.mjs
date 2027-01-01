// Vaults approved through Blueshift's Vector, against Vector and its ML-DSA-44 verifier built from the commits that are
// deployed on mainnet (600d4518 and f6318722). Put the two .so files in tests/vector-bin/ (they are not committed).
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import { generateKeyPairSigner, getProgramDerivedAddress, lamports, getAddressEncoder, getAddressDecoder, getTransactionDecoder, getBase64Encoder, getCompiledTransactionMessageDecoder } from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { keysFromSeed, createVaultEngine, ataOf } from '../sdk/vault3.mjs'
import { makeRelayer } from '../relayer/core.mjs'
import { makeWatcher } from '../relayer/watch.mjs'
import { decodePost, encodePost } from '../sdk/yard.mjs'
import { giveBurnToken, BURN, ONE } from './burn.mjs'
import { prepareOpen, BOUGHT } from './open.mjs'
import * as vec from '../sdk/vector.mjs'
import { LEAN_TEST_ID as lean, GUARD_TEST_ID as guard, BURN_TEST_MINT } from './lean-id.mjs'

const file = p => new URL(p, import.meta.url).pathname
const SOL = 1_000_000_000n, enc = getAddressEncoder(), dec = getAddressDecoder()
const posts = [], logs = []
// The yard on Edgenet, stood in for by a list.
const yard = { async post(seed, text) { posts.push({ tx: 'post' + posts.length, time: 0, text }); return 'post' + (posts.length - 1) }, async read() { return [...posts].reverse() } }
/** Post to the yard, then let one watcher pass run it. */
const viaYard = async order => { const p = await order; const ran = await watch(); assert.equal(ran.length, 1, logs.join('\n')); return p }
let quoteAll, config, scratchAddress, linkedEngine, svm, watch, executor, engine, keys, relayerKey, prepared, TOKEN, poolAuth, poolSol, poolTok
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
const seen = new Set(), sizes = []
const account = a => { const x = svm.getAccount(a); return !x || x.exists === false ? null : { data: Uint8Array.from(x.data), owner: x.programAddress, lamports: x.lamports } }
function run(wire) {
  sizes.push(Buffer.from(wire, 'base64').length)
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
  svm.addProgramFromFile(vec.VECTOR, file('vector-bin/vector_program.so'))
  svm.addProgramFromFile(vec.MLDSA44, file('vector-bin/vector_mldsa44_program.so'))
  const scratch = scratchAddress = (await generateKeyPairSigner()).address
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
  quoteAll = async q => {
    if (q.taker !== prepared.buyer) return route(q)
    // The stand-in at Jupiter's address, in the shape of Jupiter's build answer.
    const { swap } = prepared
    return { outAmount: String(BOUGHT), otherAmountThreshold: String(BOUGHT), swapInstruction: { programId: gate.JUPITER, data: Buffer.from(swap.data).toString('base64'), accounts: swap.accounts.map(a => ({ pubkey: a.address, isSigner: !!a.signer, isWritable: !!a.writable })) } }
  }
  const quote = quoteAll
  engine = createVaultEngine({ config, chain, quote, yard })
  linkedEngine = createVaultEngine({ config: { ...config, vector: true }, chain, quote, yard })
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


const vaultKeyFunds = () => svm.airdrop(keys.vaultKey.address, lamports(SOL))
const raw = async ixs => {
  const { pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, getBase64EncodedWireTransaction } = await import('@solana/kit')
  return run(getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(keys.vaultKey, m), m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 40 * 1024 * 1024 }, m), m => appendTransactionMessageInstructions(ixs, m)))))
}
const moves = async (e, label) => {
  const vault = await e.find(keys), to = (await generateKeyPairSigner()).address, bblx = (await e.holdings(vault)).bblx
  svm.airdrop(vault.authority, lamports(SOL))
  await e.sendSol(keys, to, SOL / 4n, 'self')
  assert.equal(bal(to), SOL / 4n, label)
  const pending = await e.sendSol(keys, to, SOL / 8n, 'yard')
  assert.equal(await e.status(keys, pending), 'waiting')
  assert.equal((await watch()).length, 1, logs.join('\n'))
  assert.equal(bal(to), SOL * 3n / 8n, label)
  assert.equal(await e.status(keys, pending), 'done')
  await e.swap(keys, await e.price(keys, gate.WSOL, TOKEN, SOL / 10n), 'self')
  seen.add(await ataOf(vault.authority, TOKEN, gate.TOKEN_PROGRAM))
  await viaYard(e.swap(keys, await e.price(keys, TOKEN, gate.WSOL, SOL / 100n), 'yard'))
  assert.deepEqual((await e.holdings(vault)).tokens, [], label)
  assert.equal((await e.holdings(vault)).bblx, bblx - 4n * BURN, label)
}

let before_
test('an old vault upgrades: same address, same funds, then everything still works', async () => {
  vaultKeyFunds()
  const vault = await engine.open(keys)
  assert.equal(vault.linked, undefined)
  svm.airdrop(vault.authority, lamports(SOL))
  before_ = { authority: vault.authority, sol: bal(vault.authority), bblx: (await engine.holdings(vault)).bblx }
  const spent = bal(keys.vaultKey.address)
  sizes.length = 0
  await linkedEngine.upgrade(keys)
  const after = await linkedEngine.find(keys)
  assert.equal(after.linked, true)
  assert.equal(after.authority, before_.authority)
  assert.equal(bal(after.authority), before_.sol)
  assert.equal((await linkedEngine.holdings(after)).bblx, before_.bblx - BURN)
  console.log(`  upgrade: ${sizes.length} transactions (${sizes.join(', ')} bytes), ${Number(spent - bal(keys.vaultKey.address)) / 1e9} SOL`)
  assert.deepEqual(await linkedEngine.upgrade(keys), { done: true })
  await moves(linkedEngine, 'upgraded')
})

test('after the upgrade the old approval path moves nothing', async () => {
  const vault = await linkedEngine.find(keys), to = (await generateKeyPairSigner()).address
  const data = new Uint8Array(12), v = new DataView(data.buffer)
  v.setUint32(0, 2, true); v.setBigUint64(4, 1000n, true)
  const action = { program: gate.SYSTEM_PROGRAM, data, accounts: [{ address: vault.authority, signer: true, writable: true }, { address: to, writable: true }] }
  const state = account(vault.state).data
  const nonce = new DataView(state.buffer).getBigUint64(48, true), expiry = svm.getClock().slot + 100n
  const digest = gate.orderHash({ network: gate.NETWORK.devnet, lean, state: vault.state, nonce, expiry, fee: 0n, action })
  await raw([gate.approveIx({ lean, scratch: scratchAddress, state: vault.state, vaultKey: keys.vaultKey, expiry, fee: 0n, action, signature: gate.signOrder(digest, keys.mldsa.secretKey) })])
  const burn = await gate.burnAccount(vault.authority, BURN_TEST_MINT, gate.TOKEN_PROGRAM)
  await assert.rejects(raw([gate.executeIx({ executor, relayer: keys.vaultKey, state: vault.state, done: vault.done, authority: vault.authority, pq: vault.pq, action, burn })]), /custom program error/)
  assert.equal(bal(to), 0n)
})

test('approval needs both keys', async () => {
  const vault = await linkedEngine.find(keys), vector = await vec.vectorAddress(keys.mldsa.publicKey)
  const action = gate.checkpointModeAction(executor, false), expiry = svm.getClock().slot + 100n
  const approve = gate.approveLinkedIx({ executor, state: vault.state, done: vault.done, vaultKey: keys.vaultKey, vector, expiry, action })
  const nonce = () => account(vector).data.slice(0, 32)
  // Vault key alone.
  await assert.rejects(raw([approve]), /custom program error/)
  // Another ML-DSA key's signature over this account.
  const other = await keysFromSeed(new Uint8Array(32).fill(9))
  const sign = secretKey => vec.signedByVector({ vector, nonce: nonce(), secretKey, feePayer: keys.vaultKey.address, validUntil: expiry, instructions: [approve] })
  await assert.rejects(raw(sign(other.mldsa.secretKey)))
  // A changed action after signing.
  const signed = sign(keys.mldsa.secretKey)
  const data = approve.data.slice(); data[data.length - 1] ^= 1
  await assert.rejects(raw([signed[0], signed[1], { ...approve, data }]))
  // The ML-DSA signature without the vault key.
  const stranger = await generateKeyPairSigner()
  const foreign = gate.approveLinkedIx({ executor, state: vault.state, done: vault.done, vaultKey: stranger, vector, expiry, action })
  await assert.rejects(raw(vec.signedByVector({ vector, nonce: nonce(), secretKey: keys.mldsa.secretKey, feePayer: keys.vaultKey.address, validUntil: expiry, instructions: [foreign] })))
  await raw(sign(keys.mldsa.secretKey))
})

test('checkpoint mode on a linked vault: sends wait', async () => {
  const to = (await generateKeyPairSigner()).address
  const clock = svm.getClock(); clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000)); svm.setClock(clock)
  await viaYard(linkedEngine.setCheckpointMode(keys, true))
  const sent = await linkedEngine.sendSol(keys, to, 10_000_000n)
  assert.equal(sent.waits, true)
  assert.equal((await watch()).length, 0)
  assert.equal((await linkedEngine.waiting(keys)).ready, false)
  const checkpoint = () => {
    const d = new Uint8Array(175); d.set([0xee, 0x54, 0x39, 0x5b, 0xde, 0x0a, 0xe5, 0xa7])
    new DataView(d.buffer).setBigUint64(8, svm.getClock().slot + 1n, true)
    svm.setAccount({ address: gate.AFTERGLOW_LATEST, data: d, executable: false, lamports: lamports(SOL), programAddress: 'Afterg1owgMvi2UpoXsuQUsFYPEXR7MXJQfv3T5B1xGQ', space: 175n })
  }
  checkpoint()
  assert.equal((await watch()).length, 1, logs.join('\n'))
  assert.equal(bal(to), 10_000_000n)
  const off = await linkedEngine.setCheckpointMode(keys, false, 'self')
  checkpoint()
  await linkedEngine.runPosted(keys, off)
  assert.equal((await linkedEngine.find(keys)).checkpoint, false)
})

test('close returns the state rent and the Vector rent; then a new vault opens with Vector', async () => {
  const vault = await linkedEngine.find(keys), to = (await generateKeyPairSigner()).address
  const held = await linkedEngine.holdings(vault)
  await linkedEngine.sendToken(keys, BURN_TEST_MINT, to, held.bblx - 2n * BURN, 'self')
  await linkedEngine.sendSol(keys, to, bal(vault.authority), 'self')
  const before = bal(keys.vaultKey.address)
  svm.warpToSlot(svm.getClock().slot + 5n)
  await linkedEngine.close(keys)
  console.log(`  close returned ${Number(bal(keys.vaultKey.address) - before) / 1e9} SOL`)
  assert.equal(account(await vec.vectorAddress(keys.mldsa.publicKey))?.lamports || 0n, 0n)
  const next = await linkedEngine.find(keys)
  assert.deepEqual([next.index, next.status], [1, 'new'])
})

test('a new vault opens in a few transactions and works', async () => {
  const vault = await linkedEngine.find(keys)
  config.pool = (await prepareOpen(svm, { executor, state: vault.state, authority: vault.authority }))
  prepared = config.pool; config.pool = prepared.pool
  for (const a of [prepared.burn.account, prepared.passing, prepared.wsol]) svm.setAccount({ address: a, data: new Uint8Array(0), executable: false, lamports: lamports(0n), programAddress: gate.SYSTEM_PROGRAM, space: 0n })
  vaultKeyFunds()
  sizes.length = 0
  const spent = bal(keys.vaultKey.address)
  const e = createVaultEngine({ config: { ...config, vector: true }, chain, quote: quoteAll, yard })
  const opened = await e.open(keys)
  assert.equal(opened.status, 'open')
  assert.equal(opened.linked, true)
  assert.equal(sizes.length, 3)
  console.log(`  open: ${sizes.length} transactions (${sizes.join(', ')} bytes), ${Number(spent - bal(keys.vaultKey.address)) / 1e9} SOL`)
  assert.equal((await e.holdings(opened)).bblx, BOUGHT)
  await moves(e, 'new')
})
