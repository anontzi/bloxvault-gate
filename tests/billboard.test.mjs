// Billboards: the slot program on its own with ordinary wallets, then rented from a real vault through the executor.
// Build first: npm run build:lean && npm run build:program && npm run build:standin && npm run build:billboard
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
import { appendTransactionMessageInstructions, createTransactionMessage, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners } from '@solana/kit'
import * as bb from '../sdk/billboard.mjs'
import { PLATFORM_TEST as platform } from './platform-id.mjs'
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


const K = 1_000_000n, TP = gate.TOKEN_PROGRAM
let board, alice, bob, carol, dan
const bblx = async who => { const a = account(await ataOf(who, bb.BBLX, TP)); return a ? new DataView(a.data.buffer).getBigUint64(64, true) : 0n }
const supply = () => new DataView(account(bb.BBLX).data.buffer).getBigUint64(36, true)
const hash = n => new Uint8Array(32).fill(n)
const send = async (signer, ...ix) => {
  const msg = pipe(createTransactionMessage({ version: 0 }), m => setTransactionMessageFeePayerSigner(signer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m), m => appendTransactionMessageInstructions(ix, m))
  const r = svm.sendTransaction(await signTransactionMessageWithSigners(msg)); svm.expireBlockhash()
  if (r instanceof FailedTransactionMetadata) throw new Error(r.meta().logs().join('\n') || String(r.err()))
}
const slotNow = async i => (await bb.board(chain, board))[i]
const take = async (signer, slot, { most, content = hash(1), previous, video } = {}) => {
  previous ??= await slotNow(slot)
  return send(signer, await bb.takeInstruction({ signer, program: board, owner: signer.address, slot, most: most ?? bb.priceOf(previous), content, previous, tokenProgram: TP, platform, video }))
}
const claim = async signer => {
  const seats = (await bb.rewards(chain, board, signer.address)).flatMap(r => r.seats.map(s => s.address))
  return send(signer, await bb.claimInstruction({ signer, program: board, seats, tokenProgram: TP }))
}
async function wallet(amount) {
  const s = await generateKeyPairSigner()
  svm.airdrop(s.address, lamports(SOL))
  const a = await ataOf(s.address, bb.BBLX, TP); seen.add(a); putToken(a, bb.BBLX, s.address, amount)
  return s
}

before(async () => {
  board = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(board, file('../billboard/target/deploy/brainblox_billboard.so'))
  svm.addProgramFromFile(bb.CORE, file('./core/mpl_core_program.so'))
  const m = new Uint8Array(82); new DataView(m.buffer).setBigUint64(36, 1_000_000_000n * K, true); m[44] = 6; m[45] = 1
  svm.setAccount({ address: bb.BBLX, data: m, executable: false, lamports: lamports(SOL), programAddress: TP, space: 82n })
  ;[alice, bob, carol, dan] = await Promise.all([1, 2, 3, 4].map(() => wallet(1_000_000n * K)))
  // lamports sent ahead of time must not stop the board, the collection or a certificate from being made
  for (const a of [await bb.boardAddress(board), await bb.collectionAddress(board), await bb.certificateAddress(board, 0)]) svm.airdrop(a, lamports(2_000_000n))
  await send(alice, await bb.createBoardInstruction(board, alice, TP))
  seen.add(await ataOf(await bb.boardAddress(board), bb.BBLX, TP))
})

/** The certificate of a slot, read as a Core asset. */
async function cert(i) {
  const a = account(await bb.certificateAddress(board, i))
  if (!a) return null
  const v = new DataView(a.data.buffer, a.data.byteOffset), by = a.data[33] ? 34 + 32 : 34, n = v.getUint32(by, true), u = v.getUint32(by + 4 + n, true)
  const text = (at, len) => new TextDecoder().decode(a.data.subarray(at, at + len))
  return { program: a.owner, owner: dec.decode(a.data.subarray(1, 33)), name: text(by + 4, n), uri: text(by + 8 + n, u) }
}

test('a certificate can be made before the first rent: the board holds it, and it moves to the first owner', async () => {
  const before = bal(dan.address)
  await send(dan, await bb.certifyInstruction(board, dan, 12))
  console.log('# rent for one certificate, lamports', before - bal(dan.address))
  assert.equal((await cert(12)).owner, await bb.boardAddress(board))
  await assert.rejects(send(dan, await bb.certifyInstruction(board, dan, 12)))
  await assert.rejects(send(dan, await bb.certifyInstruction(board, dan, 20)))
  await take(alice, 12)
  assert.equal((await cert(12)).owner, alice.address)
})

test('an empty slot costs by its kind and all of it is burned; its certificate is made for the owner', async () => {
  const had = await bblx(alice.address), total = supply()
  await take(alice, 0, { content: hash(7) })
  const s = await slotNow(0)
  assert.deepEqual([s.owner, s.paid, s.takes, s.video, [...s.content]], [alice.address, bb.entryOf(0), 1, false, [...hash(7)]])
  assert.equal(had - await bblx(alice.address), 100_000n * K)
  assert.equal(total - supply(), 100_000n * K)
  assert.deepEqual(await cert(0), { program: bb.CORE, owner: alice.address, name: 'BrainBlox Billboard #1', uri: 'https://vault-relay.brainblox.world/billboard/nft/1.json' })
  await take(alice, 4); await take(alice, 19)
  assert.equal(had - await bblx(alice.address), 175_000n * K)
  assert.equal((await cert(19)).name, 'BrainBlox Billboard #20')
})

test('taking over pays 1.25x: the owner gets 1.12x back, the rest is burned, and the certificate moves', async () => {
  const a = await bblx(alice.address), b = await bblx(bob.address), total = supply()
  await take(bob, 0)
  assert.equal(b - await bblx(bob.address), 125_000n * K)
  assert.equal(await bblx(alice.address) - a, 112_000n * K)
  assert.equal(total - supply(), 13_000n * K)
  assert.equal((await cert(0)).owner, bob.address)
})

test('the owner of a certificate can not send it on', async () => {
  const asset = await bb.certificateAddress(board, 0), collection = await bb.collectionAddress(board)
  const ro = address => ({ address, role: 0 })
  await assert.rejects(send(bob, { programAddress: bb.CORE, data: new Uint8Array([14, 0]), accounts: [
    { address: asset, role: 1 }, ro(collection), { address: bob.address, role: 3, signer: bob }, ro(bb.CORE), ro(carol.address), ro(gate.SYSTEM_PROGRAM), ro(bb.CORE)] }))
  assert.equal((await cert(0)).owner, bob.address)
})

test('former owners share 0.05x and claim it once', async () => {
  await assert.rejects(claim(alice), 'nothing yet: alice had no one before her')
  const total = supply(), c = await bblx(carol.address)
  await take(carol, 0)                       // 156,250: bob gets 140,000, alice may claim 6,250
  assert.equal(c - await bblx(carol.address), 156_250n * K)
  assert.equal(total - supply(), 10_000n * K)
  const a = await bblx(alice.address)
  await claim(alice)
  assert.equal(await bblx(alice.address) - a, 6_250n * K)
  await assert.rejects(claim(alice))
  await take(dan, 0)                         // 195,312.5: 7,812.5 shared by alice and bob
  const a2 = await bblx(alice.address), b2 = await bblx(bob.address)
  await claim(alice); await claim(bob)
  assert.equal(await bblx(alice.address) - a2, 3_906_250_000n)
  assert.equal(await bblx(bob.address) - b2, 3_906_250_000n)
})

test('video: any slot, and 0.1 SOL goes to the platform each time a new owner puts one up', async () => {
  const sol = () => bal(platform)
  await take(bob, 1, { video: true })
  assert.equal(sol(), bb.VIDEO_FEE)
  assert.equal((await slotNow(1)).video, true)
  await take(carol, 1)                       // a picture over a video: no fee
  assert.equal(sol(), bb.VIDEO_FEE)
  assert.equal((await slotNow(1)).video, false)
  await take(dan, 1, { video: true })
  assert.equal(sol(), bb.VIDEO_FEE * 2n)
  await take(bob, 19, { video: true })       // a banner takes a video too
  assert.equal(sol(), bb.VIDEO_FEE * 3n)
  assert.equal((await slotNow(19)).video, true)
})

test('refused: own slot, price above what was accepted, wrong previous owner, no BBLX, someone else\'s seat', async () => {
  await assert.rejects(take(dan, 0), /custom program error: 0x2/)
  await assert.rejects(take(alice, 0, { most: bb.entryOf(0) }), /custom program error: 0x1/)
  const now = await slotNow(0)
  await assert.rejects(take(alice, 0, { previous: { ...now, owner: bob.address } }), 'the 1.12x can only go to the real owner')
  const poor = await wallet(10n * K)
  await assert.rejects(take(poor, 7))
  assert.equal(await cert(7), null, 'no certificate without payment')
  await assert.rejects(take(alice, 20, { previous: { slot: 20, paid: 0n, takes: 0 } }))
  assert.equal((await bb.rewards(chain, board, carol.address)).length, 0, 'carol has nothing until someone after dan takes it')
  const bobSeat = await bb.seatAddress(board, 0, 2)
  await assert.rejects(send(alice, await bb.claimInstruction({ signer: alice, program: board, seats: [bobSeat], tokenProgram: TP })))
  assert.deepEqual(await slotNow(0), now, 'nothing changed')
})

test('rented from a vault with one approval, paid from the vault\'s BBLX, and the vault holds the certificate', async () => {
  svm.airdrop(keys.vaultKey.address, lamports(SOL / 5n))
  const vault = await engine.open(keys)
  svm.airdrop(vault.authority, lamports(SOL))
  const mine = await ataOf(vault.authority, bb.BBLX, TP); seen.add(mine); putToken(mine, bb.BBLX, vault.authority, 200_000n * K)
  const before = bal(platform)
  const r = await bb.take({ engine, keys, vault: await engine.find(keys), chain, program: board, guard, slot: 3, content: hash(9), solHeld: bal(vault.authority), platform, video: true })
  assert.equal(r.price, bb.entryOf(3))
  assert.equal(bal(platform) - before, bb.VIDEO_FEE)
  assert.equal((await slotNow(3)).owner, vault.authority)
  assert.equal((await cert(3)).owner, vault.authority)
  assert.equal(await bblx(vault.authority), 150_000n * K - 0n)
  await take(bob, 3)
  assert.equal((await cert(3)).owner, bob.address)
  assert.equal(await bblx(vault.authority), 206_000n * K, 'the 1.12x lands in the vault')
  await take(carol, 3)
  await bb.claim({ engine, keys, vault: await engine.find(keys), chain, program: board, guard, slot: 3, solHeld: bal(vault.authority) })
  assert.equal(await bblx(vault.authority), 209_125n * K)
})
