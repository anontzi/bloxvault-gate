// The engine the app uses, end to end against the real programs in LiteSVM, with the real relayer core in between.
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
let svm, watch, executor, engine, keys, relayerKey, prepared, TOKEN, poolAuth, poolSol, poolTok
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
  const config = { network: 'devnet', lean, executor, guard, scratch, burnMint: BURN_TEST_MINT, relayer: relayerKey.address, pool: null }
  const relayer = makeRelayer({ chain, signer: relayerKey, lean, executor })
  const quote = async q => {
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

test('the same 24 words give the same keys and the same vault', async () => {
  const again = await keysFromSeed(new Uint8Array(32).fill(5))
  assert.equal(again.vaultKey.address, keys.vaultKey.address)
  assert.equal((await engine.find(again)).authority, (await engine.find(keys)).authority)
})

test('opening needs SOL on the vault key, then makes the vault and buys BBLX', async () => {
  await assert.rejects(engine.open(keys), /not enough SOL/)
  svm.airdrop(keys.vaultKey.address, lamports(SOL / 5n))
  const steps = []
  const vault = await engine.open(keys, s => steps.push(s))
  assert.equal(vault.status, 'open')
  assert.equal(steps.filter(s => s === 'prepare').length, gate.PREPARE_STEPS)
  assert.equal((await engine.holdings(vault)).bblx, BOUGHT)
  console.log(`  opening spent ${Number(SOL / 5n - bal(keys.vaultKey.address)) / 1e9} SOL of the vault key`)
})

test('run it yourself: no relayer, and the fee for a new token account comes back to you', async () => {
  const vault = await engine.find(keys), runner = bal(relayerKey.address), setup = bal(keys.vaultKey.address)
  svm.airdrop(vault.authority, lamports(SOL))
  const to = (await generateKeyPairSigner()).address
  const r1 = await engine.sendSol(keys, to, SOL / 4n, 'self')
  assert.deepEqual([bal(to), r1.fee], [SOL / 4n, 0n])
  const r2 = await engine.sendToken(keys, BURN_TEST_MINT, to, 100n * ONE, 'self')
  const dest = await ataOf(to, BURN_TEST_MINT, gate.TOKEN_PROGRAM)
  seen.add(dest)
  assert.equal(new DataView(account(dest).data.buffer).getBigUint64(64, true), 100n * ONE)
  assert.ok(r2.fee > 0n)
  assert.equal(bal(relayerKey.address), runner, 'nobody else was paid')
  assert.ok(setup - bal(keys.vaultKey.address) <= 20_000n, 'the setup address only paid network fees')
  assert.equal((await engine.holdings(vault)).bblx, BOUGHT - 2n * BURN - 100n * ONE)
})

test('post to the yard: anyone runs it and is paid; a changed post does nothing', async () => {
  const vault = await engine.find(keys), before = bal(relayerKey.address)
  const to = (await generateKeyPairSigner()).address
  const pending = await engine.sendSol(keys, to, SOL / 8n, 'yard')
  assert.equal(await engine.status(keys, pending), 'waiting')
  assert.equal(bal(to), 0n, 'nothing moves until someone runs it')
  // Someone posts the same order with another destination: the chain refuses it.
  const good = posts.at(-1).text, thief = (await generateKeyPairSigner()).address
  posts.at(-1).text = good.replace(to, thief)
  assert.equal((await watch()).length, 0)
  assert.equal(bal(thief), 0n)
  posts.at(-1).text = good
  assert.equal((await watch()).length, 1, logs.join('\n'))
  assert.equal(bal(to), SOL / 8n)
  assert.ok(bal(relayerKey.address) > before)
  assert.equal(await engine.status(keys, pending), 'done')
  assert.equal((await watch()).length, 0, 'it runs once')
  assert.equal((await engine.find(keys)).nonce, vault.nonce + 1n)
})

test('nobody takes it: run it yourself, or let it expire', async () => {
  const to = (await generateKeyPairSigner()).address
  const first = await engine.sendSol(keys, to, SOL / 100n, 'yard')
  await engine.runPosted(keys, first)
  assert.equal(bal(to), SOL / 100n)
  assert.equal(await engine.status(keys, first), 'done')
  const second = await engine.sendSol(keys, to, SOL / 100n, 'yard')
  svm.warpToSlot(svm.getClock().slot + 2000n)
  assert.equal(await engine.status(keys, second), 'expired')
  assert.equal((await watch()).length, 0)
  await assert.rejects(engine.runPosted(keys, second))
  assert.equal(bal(to), SOL / 100n)
})

test('swap SOL into a token inside the vault and back again', async () => {
  const vault = await engine.find(keys), relayerBefore = bal(relayerKey.address)
  const start = bal(vault.authority), bblx = (await engine.holdings(vault)).bblx
  const q = await engine.price(keys, gate.WSOL, TOKEN, SOL / 10n)
  const shown = await engine.swapFee(keys, gate.WSOL, TOKEN)
  const r = await viaYard(engine.swap(keys, q, 'yard'))
  assert.equal(shown.fee, r.fee)
  const account = await ataOf(vault.authority, TOKEN, gate.TOKEN_PROGRAM)
  seen.add(account)
  assert.deepEqual((await engine.holdings(vault)).tokens.map(t => [t.mint, t.amount]), [[TOKEN, SOL / 100n]])
  assert.equal(start - bal(vault.authority), SOL / 10n + r.fee - shown.back)
  const shown2 = await engine.swapFee(keys, TOKEN, gate.WSOL, 'self')
  const back = await engine.swap(keys, await engine.price(keys, TOKEN, gate.WSOL, SOL / 100n), 'self')
  assert.equal(start - bal(vault.authority), r.fee - shown.back + back.fee - shown2.back)
  assert.deepEqual((await engine.holdings(vault)).tokens, [])
  assert.equal((await engine.holdings(vault)).bblx, bblx - 2n * BURN)
  assert.ok(bal(relayerKey.address) >= relayerBefore, 'the relayer is not out of pocket')
})

test('a swap that slips is tried once more, then stops; slippage is capped at 5%', async () => {
  const send = chain.send
  let slips = 0, retried = 0
  chain.send = async w => { if (slips > 0) { slips--; throw new Error('the transaction failed: {"InstructionError":[4,{"Custom":6001}]}') } return send(w) }
  try {
    const vault = await engine.find(keys), tokens = async () => (await engine.holdings(vault)).tokens.map(t => [t.mint, t.amount])
    const buy = () => engine.price(keys, gate.WSOL, TOKEN, SOL / 10n)
    slips = 1
    await engine.swapWithRetry(keys, await buy(), 'self', () => retried++)
    assert.equal(retried, 1)
    assert.deepEqual(await tokens(), [[TOKEN, SOL / 100n]], 'swapped once, on the second try')
    slips = 2
    await assert.rejects(engine.swapWithRetry(keys, await buy(), 'self'), e => e.priceMoved === true)
    assert.deepEqual(await tokens(), [[TOKEN, SOL / 100n]], 'nothing swapped')
    const q = await buy()
    slips = 1
    await assert.rejects(engine.swapWithRetry(keys, { ...q, min: q.min * 102n / 100n }, 'self'), e => e.priceMoved === true, 'a new price more than 1% lower is not sent by itself')
    assert.equal(slips, 0)
    assert.equal((await engine.price(keys, gate.WSOL, TOKEN, SOL / 10n, 500)).slippageBps, 500)
    await assert.rejects(engine.price(keys, gate.WSOL, TOKEN, SOL / 10n, 501), /at most 5%/)
    chain.send = async () => { throw new Error('something else') }
    await assert.rejects(engine.swapWithRetry(keys, await buy(), 'self'), /something else/)
    chain.send = send
    await engine.swap(keys, await engine.price(keys, TOKEN, gate.WSOL, SOL / 100n), 'self')
    assert.deepEqual(await tokens(), [])
  } finally { chain.send = send }
})

test('checkpoint mode through the engine: sends wait, swaps do not', async () => {
  const to = (await generateKeyPairSigner()).address
  // LiteSVM's clock starts at 0; the engine compares the queue time with the real one.
  const clock = svm.getClock(); clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000)); svm.setClock(clock)
  await viaYard(engine.setCheckpointMode(keys, true))
  assert.equal((await engine.find(keys)).checkpoint, true)

  const before = bal(to)
  const sent = await engine.sendSol(keys, to, 10_000_000n)
  assert.equal(sent.waits, true)
  assert.equal((await watch()).length, 0, 'the watcher ran it before a checkpoint')
  assert.equal((await engine.waiting(keys)).ready, false)
  assert.equal(bal(to), before)

  const d = new Uint8Array(175); d.set([0xee, 0x54, 0x39, 0x5b, 0xde, 0x0a, 0xe5, 0xa7])
  new DataView(d.buffer).setBigUint64(8, svm.getClock().slot + 1n, true)
  svm.setAccount({ address: gate.AFTERGLOW_LATEST, data: d, executable: false, lamports: lamports(SOL), programAddress: 'Afterg1owgMvi2UpoXsuQUsFYPEXR7MXJQfv3T5B1xGQ', space: 175n })
  assert.equal((await engine.waiting(keys)).ready, true)
  assert.equal((await watch()).length, 1, logs.join('\n'))
  assert.equal(bal(to) - before, 10_000_000n)

  // A swap stays in the vault: it runs from the yard at once, both ways. The checkpoint is now older than the order.
  const vault = await engine.find(keys)
  await viaYard(engine.swap(keys, await engine.price(keys, gate.WSOL, TOKEN, SOL / 20n), 'yard'))
  await engine.swap(keys, await engine.price(keys, TOKEN, gate.WSOL, SOL / 200n), 'self')
  assert.deepEqual((await engine.holdings(vault)).tokens, [])

  const off = await engine.setCheckpointMode(keys, false, 'self')
  assert.equal(off.waits, true)
  assert.equal((await engine.find(keys)).checkpoint, true)
  new DataView(d.buffer).setBigUint64(8, svm.getClock().slot + 1n, true)
  svm.setAccount({ address: gate.AFTERGLOW_LATEST, data: d, executable: false, lamports: lamports(SOL), programAddress: 'Afterg1owgMvi2UpoXsuQUsFYPEXR7MXJQfv3T5B1xGQ', space: 175n })
  await engine.runPosted(keys, off)
  assert.equal((await engine.find(keys)).checkpoint, false)
})

test('close refuses while anything is left, then returns the rent', async () => {
  await assert.rejects(engine.close(keys), /move everything out/)
  const vault = await engine.find(keys), to = (await generateKeyPairSigner()).address
  let held = await engine.holdings(vault)
  await engine.sendToken(keys, BURN_TEST_MINT, to, held.bblx - 2n * BURN, 'self')   // keep 69 for this order and 69 for the SOL
  await engine.sendSol(keys, to, bal(vault.authority), 'self')
  held = await engine.holdings(vault)
  assert.deepEqual([held.sol, held.bblx], [0n, 0n])
  const before = bal(keys.vaultKey.address)
  await engine.close(keys)
  assert.ok(bal(keys.vaultKey.address) > before)
  assert.equal((await engine.find(keys)).index, 1, 'a closed state key is not used again')
  // The setup SOL and the rent come back to the user's own wallet.
  const home = (await generateKeyPairSigner()).address, setup = await engine.setupBalance(keys)
  assert.equal(await engine.sweep(keys, home), setup - 5_000n)
  assert.deepEqual([bal(home), await engine.setupBalance(keys)], [setup - 5_000n, 0n])
})
