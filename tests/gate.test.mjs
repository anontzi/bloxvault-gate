// Both programs in LiteSVM: the Lean program approves, the executor carries out.
// Build first: npm run build:lean && npm run build:program
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { sha256 } from '@noble/hashes/sha2.js'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
  getAddressEncoder, getBase64EncodedWireTransaction, AccountRole, getProgramDerivedAddress,
} from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { giveBurnToken, BURN, ONE } from './burn.mjs'
import { prepareOpen, BOUGHT } from './open.mjs'
import { LEAN_TEST_ID as lean, GUARD_TEST_ID as guard } from './lean-id.mjs'

const file = p => new URL(p, import.meta.url).pathname
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', SOL = 1_000_000_000n
const enc = getAddressEncoder(), network = gate.NETWORK.devnet
let scratch, burn, svm, executor, relayer, vaultKey, stateKey, mldsa, state, authority, done, pq, mint, vaultToken, destToken, otherToken, size

async function send(ixs, payer = relayer) {
  const tx = await signTransactionMessageWithSigners(pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(payer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 4_000_000 }, m),
    m => appendTransactionMessageInstructions(ixs, m)))
  size = Buffer.from(getBase64EncodedWireTransaction(tx), 'base64').length
  const res = svm.sendTransaction(tx)
  svm.expireBlockhash()
  if (res instanceof FailedTransactionMetadata) return { ok: false, err: String(res.err()), logs: res.meta().logs().join('\n') }
  return { ok: true, cu: Number(res.computeUnitsConsumed()) }
}
const data = k => Uint8Array.from(svm.getAccount(k).data)
const held = k => new DataView(data(k).buffer).getBigUint64(64, true)
const bal = k => svm.getBalance(k) ?? 0n
const nonce = () => gate.nextNonce(data(state))
const approved = () => new DataView(data(state).buffer).getBigUint64(20608, true)
const setToken = (k, d) => svm.setAccount({ address: k, data: d, executable: false, lamports: lamports(3_000_000n), programAddress: TOKEN, space: BigInt(d.length) })
function tokenAccount(owner, amount) {
  const d = new Uint8Array(165)
  d.set(enc.encode(mint), 0); d.set(enc.encode(owner), 32)
  new DataView(d.buffer).setBigUint64(64, amount, true)
  d[108] = 1
  return d
}
const tokenSend = (amount, dest = destToken) => {
  const d = new Uint8Array(9); d[0] = 3; new DataView(d.buffer).setBigUint64(1, amount, true)
  return { program: TOKEN, data: d, accounts: [{ address: vaultToken, writable: true }, { address: dest, writable: true }, { address: authority, signer: true }] }
}
const solSend = (dest, amount) => {
  const d = new Uint8Array(12); const v = new DataView(d.buffer); v.setUint32(0, 2, true); v.setBigUint64(4, amount, true)
  return { program: gate.SYSTEM_PROGRAM, data: d, accounts: [{ address: authority, signer: true, writable: true }, { address: dest, writable: true }] }
}

/** The approval of `action`. `signed` signs something else than what is sent. */
function approve(action, { expiry = 1000n, fee = 0n, key = mldsa, by = vaultKey, signed = {} } = {}) {
  const order = gate.orderHash({ network, lean, state, nonce: nonce(), expiry, fee, action, ...signed })
  return gate.approveIx({ lean, scratch, state, vaultKey: by, expiry, fee, action, signature: gate.signOrder(order, key.secretKey) })
}
const execute = (action, by = relayer) => gate.executeIx({ executor, relayer: by, state, done, authority, pq, burn, action })

async function refused(ix, why) {
  const snap = () => [approved(), nonce(), bal(authority), held(vaultToken), data(done).join()]
  const before = snap()
  const r = await send([ix])
  assert.equal(r.ok, false, why + ' was accepted')
  assert.deepEqual(snap(), before, why + ' changed something')
}

before(async () => {
  svm = new LiteSVM()
  executor = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(lean, file('../lean/build/gate.so'))
  // Filled with junk on purpose: the program zeroes it before every use.
  scratch = (await generateKeyPairSigner()).address
  svm.setAccount({ address: scratch, data: new Uint8Array(gate.SCRATCH_LEN).fill(255), executable: false, lamports: lamports(1_000_000_000n), programAddress: lean, space: BigInt(gate.SCRATCH_LEN) })
  svm.addProgramFromFile(guard, file('../lean/build/guard.so'))
  svm.addProgramFromFile(executor, file('../program/target/deploy/bloxvault_gate.so'))
  ;[relayer, vaultKey, stateKey] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))
  state = stateKey.address
  svm.airdrop(relayer.address, lamports(100n * SOL))
  mldsa = gate.newKey(new Uint8Array(32).fill(7))
  svm.warpToSlot(10n)
  ;({ authority, done, pq } = await gate.addresses(executor, state))
  ;[mint, vaultToken, destToken, otherToken] = await Promise.all([1, 2, 3, 4].map(async () => (await generateKeyPairSigner()).address))
  const m = new Uint8Array(82); m[44] = 6; m[45] = 1
  setToken(mint, m)
  setToken(vaultToken, tokenAccount(authority, 1_000_000n))
  setToken(destToken, tokenAccount(relayer.address, 0n))
  setToken(otherToken, tokenAccount(relayer.address, 0n))
  svm.airdrop(authority, lamports(SOL))
})

test('set up: create, init, prepare the key, open', async () => {
  const create = new Uint8Array(52); const v = new DataView(create.buffer)
  v.setBigUint64(4, SOL, true); v.setBigUint64(12, BigInt(gate.STATE_LEN), true); create.set(enc.encode(lean), 20)
  const r = await send([
    { programAddress: gate.SYSTEM_PROGRAM, data: create, accounts: [relayer, stateKey].map(s => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })) },
    gate.initIx({ lean, state: stateKey, vaultKey, network, mldsaPublicKey: mldsa.publicKey })])
  assert.ok(r.ok, r.err + r.logs)
  for (let i = 0; i < gate.PREPARE_STEPS; i++) {
    const p = await send([gate.prepareIx({ lean, state, scratch })])
    assert.ok(p.ok, `step ${i}: ${p.err}\n${p.logs}`)
  }
  const open = await prepareOpen(svm, { executor, state, authority })
  const o = await send([gate.openIx({ executor, payer: relayer, state, done, ...open })])
  assert.ok(o.ok, o.err + o.logs)
  assert.equal(held(open.burn.account), BOUGHT, 'the vault did not get the BBLX')
  assert.equal(bal(open.buyer), 0n)
  assert.equal(bal(open.wsol), 0n)
  assert.equal(bal(open.passing), 0n, 'the passing account was not closed')
  burn = await giveBurnToken(svm, authority)
})

test('a vault does not open unless the buy delivers within 5% of the pool price', async () => {
  const k = await generateKeyPairSigner(), s3 = k.address
  svm.setAccount({ address: s3, data: new Uint8Array(gate.STATE_LEN), executable: false, lamports: lamports(SOL), programAddress: lean, space: BigInt(gate.STATE_LEN) })
  assert.ok((await send([gate.initIx({ lean, state: k, vaultKey, network, mldsaPublicKey: mldsa.publicKey })], relayer)).ok)
  const v = await gate.addresses(executor, s3)
  const tryOpen = async (options, change = o => o) => {
    const open = change(await prepareOpen(svm, { executor, state: s3, authority: v.authority }, options))
    const r = await send([gate.openIx({ executor, payer: relayer, state: s3, done: v.done, ...open })])
    assert.equal(bal(v.done), 0n)
    return r.ok
  }
  assert.equal(await tryOpen({ out: 27_549n * ONE }, o => ({ ...o, minOut: 0n })), false, 'more than 5% under the pool price')
  assert.equal(await tryOpen({ out: 28_000n * ONE }, o => ({ ...o, minOut: 28_001n * ONE })), false, 'under the minimum asked')
  assert.equal(await tryOpen({}, o => ({ ...o, pool: { ...o.pool, base: otherToken } })), false, 'priced from another reserve')
  assert.equal(await tryOpen({ spend: gate.BUY_LAMPORTS - 1n }), false, 'spent less than 0.02 SOL')
  assert.equal(await tryOpen({ spend: 0n }), false, 'spent nothing')
  assert.equal(await tryOpen({}, o => (o.swap.accounts[4] = { address: otherToken, writable: true }, o)), false, 'bought into another account')
})

test('nothing runs before an approval', () => refused(execute(tokenSend(1n)), 'no approval'))

test('approve, then the executor sends tokens and pays the relayer', async () => {
  const action = tokenSend(1000n), before = bal(relayer.address)
  const a = await send([approve(action, { fee: 1_000_000n })])
  assert.ok(a.ok, a.err + a.logs)
  const aSize = size
  const r = await send([execute(action)])
  assert.ok(r.ok, r.err + r.logs)
  assert.equal(held(destToken), 1000n)
  assert.ok(bal(relayer.address) > before)
  console.log(`  approve ${a.cu} CU, ${aSize} bytes; execute ${r.cu} CU, ${size} bytes`)
})

test('approve and execute fit in one transaction for a small action', async () => {
  const dest = (await generateKeyPairSigner()).address, action = solSend(dest, SOL / 10n)
  const r = await send([approve(action), execute(action)])
  assert.ok(r.ok, r.err + r.logs)
  assert.equal(bal(dest), SOL / 10n)
  console.log(`  one transaction: ${r.cu} CU, ${size} bytes`)
})

test('bad approvals are refused', async () => {
  const action = tokenSend(5n), thief = await generateKeyPairSigner()
  await refused(approve(action, { key: gate.newKey(new Uint8Array(32).fill(1)) }), 'another ML-DSA key')
  await refused(approve(action, { by: thief }), 'another vault key')
  const unsigned = approve(action); unsigned.accounts[1] = { address: vaultKey.address, role: AccountRole.READONLY }
  await refused(unsigned, 'no vault key signature')
  await refused(approve(action, { signed: { action: tokenSend(6n) } }), 'a signature for another action')
  await refused(approve(action, { signed: { fee: 7n } }), 'a changed fee')
  await refused(approve(action, { signed: { expiry: 999n } }), 'a changed expiry')
  await refused(approve(action, { signed: { state: otherToken } }), "another vault's signature")
  await refused(approve(action, { signed: { network: gate.NETWORK.mainnet } }), 'another network')
  await refused(approve(action, { expiry: 9n }), 'an expired order')
  const ix = approve(action)
  assert.ok((await send([ix])).ok)
  await refused(ix, 'a replayed approval')
})

test('only the approved instruction runs, only once', async () => {
  const action = tokenSend(5n)
  await refused(execute(tokenSend(999n)), 'another amount')
  await refused(execute(tokenSend(5n, otherToken)), 'another destination')
  const flags = tokenSend(5n); flags.accounts[1].writable = false
  await refused(execute(flags), 'changed flags')
  await refused(execute({ ...action, program: executor }), 'the executor as target')
  const before = held(vaultToken)
  assert.ok((await send([execute(action)])).ok)
  assert.equal(before - held(vaultToken), 5n)
  await refused(execute(action), 'a second run')
})

test('the approved instruction can not use the relayer as a signer', async () => {
  const d = solSend(vaultKey.address, 1n)
  const action = { ...d, accounts: [{ address: relayer.address, signer: true, writable: true, keypair: relayer }, d.accounts[1]] }
  assert.ok((await send([approve(action)])).ok)
  await refused(execute(action), 'spending the relayer')
})

test('an approval expires', async () => {
  const action = tokenSend(1n)
  assert.ok((await send([approve(action, { expiry: 20n })])).ok)
  svm.warpToSlot(21n)
  await refused(execute(action), 'an expired approval')
})

test('a failing instruction leaves the approval unused', async () => {
  const action = tokenSend(10_000_000n)
  assert.ok((await send([approve(action)])).ok)
  await refused(execute(action), 'more than the vault holds')
})

test('native SOL is wrapped for the instruction and unwrapped after it', async () => {
  const wsol = await gate.wsolAccount(authority), dest = (await generateKeyPairSigner()).address
  const RENT = 2_039_280n
  const native = (owner) => {
    const d = new Uint8Array(165), v = new DataView(d.buffer)
    d.set(enc.encode(gate.WSOL), 0); d.set(enc.encode(owner), 32); d[108] = 1
    v.setUint32(109, 1, true); v.setBigUint64(113, RENT, true)
    return d
  }
  const put = (k, owner) => svm.setAccount({ address: k, data: native(owner), executable: false, lamports: lamports(RENT), programAddress: TOKEN, space: 165n })
  put(wsol, authority); put(dest, relayer.address)
  svm.airdrop(authority, lamports(SOL))
  svm.warpToSlot(30n)
  const spend = SOL / 10n
  const move = { ...tokenSend(spend - 1000n, dest), wrap: spend, unwrap: true, wsol }
  move.accounts[0] = { address: wsol, writable: true }
  assert.ok((await send([approve(move)])).ok)
  await refused(execute({ ...move, wrap: spend + 1n }), 'a changed wrap amount')
  await refused(execute({ ...move, unwrap: false }), 'a skipped unwrap')
  await refused(execute({ ...move, wsol: dest }), "another account than the vault's wrapped SOL")
  const before = bal(authority)
  const r = await send([execute(move)])
  assert.ok(r.ok, r.err + r.logs)
  assert.equal(held(dest), spend - 1000n)
  // What the instruction did not spend returns as SOL, with the wrapped account's rent.
  assert.equal(bal(authority), before - spend + 1000n + RENT)
  assert.equal(bal(wsol), 0n)
})

test('signed floors, checked by the Lean guard, stop a result the signer did not ask for', async () => {
  svm.warpToSlot(40n)
  setToken(vaultToken, tokenAccount(authority, 1_000_000n))
  setToken(destToken, tokenAccount(relayer.address, 0n))
  const send100 = floors => ({ ...tokenSend(100n), floors, guard })
  const run = async action => { assert.ok((await send([approve(action)])).ok); return action }

  await refused(execute(await run(send100([{ account: vaultToken, atLeast: 999_901n }]))), 'more spent than signed')
  const good = await run(send100([{ account: vaultToken, atLeast: 999_900n }]))
  await refused(execute({ ...good, floors: [] }), 'floors removed by the relayer')
  await refused(execute({ ...good, floors: [{ account: vaultToken, atLeast: 0n }] }), 'a floor lowered by the relayer')
  await refused(execute({ ...good, guard: lean }), 'another program in place of the guard')
  assert.ok((await send([execute(good)])).ok)
  assert.equal(held(vaultToken), 999_900n)

  // The balance stays, but control of the account does not: refused.
  const thief = (await generateKeyPairSigner()).address
  const onVaultToken = (bytes, extra) => ({ program: TOKEN, data: Uint8Array.from(bytes), accounts: [{ address: vaultToken, writable: true }, ...extra, { address: authority, signer: true }],
    floors: [{ account: vaultToken, atLeast: 0n }], guard })
  await refused(execute(await run(onVaultToken([6, 2, 1, ...enc.encode(thief)], []))), 'a changed owner')
  const d = new Uint8Array(9); d[0] = 4; new DataView(d.buffer).setBigUint64(1, 500n, true)
  await refused(execute(await run(onVaultToken(d, [{ address: thief }]))), 'a new delegate')

  // The authority's own SOL.
  const dest = (await generateKeyPairSigner()).address
  svm.airdrop(authority, lamports(SOL))
  const spend = SOL / 100n, keep = bal(authority) - spend
  const sol = atLeast => ({ ...solSend(dest, spend), floors: [{ account: authority, atLeast }], guard })
  await refused(execute(await run(sol(keep + 1n))), 'less SOL left than signed')
  assert.ok((await send([execute(await run(sol(keep)))])).ok)
  assert.equal(bal(authority), keep)
})

// ---- Checkpoint mode. The Latest account is made up here: LiteSVM stands in for Afterglow. ----
const AFTERGLOW = 'Afterg1owgMvi2UpoXsuQUsFYPEXR7MXJQfv3T5B1xGQ'
const checkpoint = (slot, { owner = AFTERGLOW, disc = [0xee, 0x54, 0x39, 0x5b, 0xde, 0x0a, 0xe5, 0xa7] } = {}) => {
  const d = new Uint8Array(175); d.set(disc, 0); new DataView(d.buffer).setBigUint64(8, slot, true)
  svm.setAccount({ address: gate.AFTERGLOW_LATEST, data: d, executable: false, lamports: lamports(3_000_000n), programAddress: owner, space: 175n })
}
const later = seconds => { const c = svm.getClock(); c.unixTimestamp += seconds; svm.setClock(c) }
const queue = () => gate.queueIx({ executor, state, done, pq })
const FAR = 10_000_000n
async function order(action, options) { const r = await send([approve(action, { expiry: FAR, fee: 3_000_000n, ...options })]); assert.ok(r.ok, r.err + r.logs) }
const runs = async (ix, what) => { const r = await send([ix]); if (!r.ok) console.log(r.logs); assert.ok(r.ok, `${what}: ${r.err}\n${r.logs}`) }
const on = () => svm.getAccount(pq).exists === false ? 0 : (data(pq)[0] ?? 0)

test('checkpoint mode: off by default, a normal order runs at once', async () => {
  svm.warpToSlot(100n)
  await order(tokenSend(1n))
  await refused(queue(), 'queueing while off')
  await runs(execute(tokenSend(1n)), 'send while off')
})

test('checkpoint mode: an approved order turns it on', async () => {
  const set = gate.checkpointModeAction(executor, true)
  await order(set)
  await runs(execute(set), 'turning it on')
  assert.equal(on(), 1)
})

test('checkpoint mode: an order waits for a checkpoint newer than its queueing', async () => {
  const action = tokenSend(2n)
  checkpoint(50n)
  await order(action)
  await refused(execute(action), 'run without queueing')
  await runs(queue(), 'queue')
  await refused(execute(action), 'run with an older checkpoint')
  checkpoint(100n)
  await refused(execute(action), 'run with a checkpoint of the same slot')
  checkpoint(101n, { owner: gate.SYSTEM_PROGRAM })
  await refused(execute(action), 'a Latest not owned by Afterglow')
  checkpoint(101n, { disc: [1, 2, 3, 4, 5, 6, 7, 8] })
  await refused(execute(action), 'another kind of account')
  checkpoint(101n)
  const swapped = execute(action); swapped.accounts[10] = { address: otherToken, role: AccountRole.READONLY }
  await refused(swapped, 'another account in place of Latest')
  const hidden = execute(action); hidden.accounts[9] = { address: otherToken, role: AccountRole.WRITABLE }
  await refused(hidden, 'another account in place of the mode account')
  const before = held(destToken)
  await runs(execute(action), 'after the checkpoint')
  assert.equal(held(destToken) - before, 2n)
})

test('checkpoint mode: queueing again does not restart the wait; a new order does', async () => {
  checkpoint(0n)
  await order(tokenSend(3n))
  await runs(queue(), 'queue')
  const first = data(pq).join()
  svm.warpToSlot(200n)
  await runs(queue(), 'queue again')
  assert.equal(data(pq).join(), first)
  await order(tokenSend(4n))
  await refused(execute(tokenSend(4n)), 'the new order rides on the old queueing')
  await refused(execute(tokenSend(3n)), 'the replaced order')
})

test('checkpoint mode: with no checkpoint, an order runs after 24 hours and not before', async () => {
  const action = tokenSend(4n)
  await runs(queue(), 'queue')
  later(24n * 3600n - 1n)
  await refused(execute(action), 'one second early')
  later(1n)
  await runs(execute(action), 'after 24 hours')
})

const JUP = gate.JUPITER, PERPS = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu'
/** A vault swap through the stand-in: 100 tokens out of the vault, `out` into `dest`, with a floor on what `dest` ends with. */
async function swapOf({ out = 90n, dest, floor, fee = 1_000_000n } = {}) {
  const pool = (await getProgramDerivedAddress({ programAddress: JUP, seeds: ['pool'] }))[0]
  const poolIn = (await generateKeyPairSigner()).address, poolOut = (await generateKeyPairSigner()).address
  setToken(poolIn, tokenAccount(pool, 0n)); setToken(poolOut, tokenAccount(pool, 1_000_000n))
  const d = new Uint8Array(16), v = new DataView(d.buffer); v.setBigUint64(0, 100n, true); v.setBigUint64(8, out, true)
  const w = a => ({ address: a, writable: true }), r = a => ({ address: a })
  return { fee, action: { program: JUP, data: d, guard, accounts: [{ address: authority, signer: true }, w(vaultToken), w(poolIn), w(poolOut), w(dest), r(pool), r(TOKEN)], floors: [{ account: dest, atLeast: floor }] } }
}
async function ownToken(amount) { const a = (await generateKeyPairSigner()).address; setToken(a, tokenAccount(authority, amount)); return a }

test('checkpoint mode: a swap that pays into the vault does not wait', async () => {
  svm.addProgramFromFile(JUP, file('./jup-standin/target/deploy/jup_standin.so'))
  const mine = await ownToken(500n)
  const good = await swapOf({ dest: mine, floor: 590n })
  await order(good.action, { fee: good.fee })
  await runs(execute(good.action), 'an instant swap')
  assert.equal(held(mine), 590n)
})

test('checkpoint mode: a swap that gains the vault nothing, pays elsewhere or pays a big fee waits', async () => {
  const mine = await ownToken(500n)
  for (const [why, o] of [
    ['no gain asked', await swapOf({ dest: mine, floor: 500n })],
    ['paid to someone else', await swapOf({ dest: destToken, floor: held(destToken) + 1n })],
    ['a fee above the instant limit', await swapOf({ dest: mine, floor: 590n, fee: 20_000_001n })],
  ]) {
    await order(o.action, { fee: o.fee })
    await refused(execute(o.action), why)
  }
})

test('checkpoint mode: a perps request for the vault does not wait; anything else to perps does', async () => {
  svm.addProgramFromFile(PERPS, file('./noop/target/deploy/noop.so'))
  const funds = await ownToken(0n)
  const disc = n => sha256(new TextEncoder().encode('global:' + n)).subarray(0, 8)
  const request = (data, owner = authority, pays = funds) => ({ program: PERPS, data, accounts: [{ address: owner, signer: owner === authority }, { address: pays, writable: true }] })
  for (const name of ['create_increase_position_market_request', 'create_decrease_position_market_request']) {
    const a = request(disc(name))
    await order(a)
    await runs(execute(a), name)
  }
  for (const [why, a] of [
    ['another instruction', request(disc('instant_decrease_position'))],
    ['another funds account', request(disc('create_decrease_position_market_request'), authority, destToken)],
    ['another owner', request(disc('create_decrease_position_market_request'), otherToken)],
  ]) {
    await order(a)
    await refused(execute(a), why)
  }
})

test('checkpoint mode: turning it off waits too', async () => {
  const off = gate.checkpointModeAction(executor, false)
  await order(off)
  await refused(execute(off), 'turned off without waiting')
  await runs(queue(), 'queue')
  await refused(execute(off), 'turned off before a checkpoint')
  checkpoint(1000n)
  await runs(execute(off), 'turned off after a checkpoint')
  assert.equal(on(), 0)
  await order(tokenSend(1n))
  await runs(execute(tokenSend(1n)), 'at once again')
})

test('checkpoint mode: a setting order can carry nothing else', async () => {
  const bad = { ...gate.checkpointModeAction(executor, true), data: new Uint8Array([2]) }
  await order(bad)
  await refused(execute(bad), 'an unknown value')
  const extra = { program: executor, accounts: tokenSend(1n).accounts, data: new Uint8Array([1]) }
  await order(extra)
  await refused(execute(extra), 'accounts on a setting order')
})

test('closing needs both signatures, and returns the rent to the vault key', async () => {
  svm.warpToSlot(50n)
  const rent = bal(state), before = bal(vaultKey.address)
  const close = ({ expiry = 1000n, key = mldsa, by = vaultKey } = {}) => {
    const order = gate.closeHash({ network, lean, state, nonce: nonce(), expiry })
    return gate.closeIx({ lean, scratch, state, vaultKey: by, expiry, signature: gate.signOrder(order, key.secretKey) })
  }
  const stillOpen = async (ix, why) => {
    assert.equal((await send([ix])).ok, false, why + ' was accepted')
    assert.equal(bal(state), rent, why + ' moved the rent')
  }
  await stillOpen(close({ key: gate.newKey(new Uint8Array(32).fill(2)) }), 'a wrong ML-DSA key')
  await stillOpen(close({ by: relayer }), 'another vault key')
  await stillOpen(close({ expiry: 49n }), 'an expired close')
  await stillOpen({ ...close(), accounts: [close().accounts[0], { address: vaultKey.address, role: AccountRole.WRITABLE }, close().accounts[2]] }, 'a close without the vault key signing')
  const r = await send([close()])
  assert.ok(r.ok, r.err + r.logs)
  console.log(`  close: ${r.cu} compute units, ${size} bytes`)
  assert.equal(bal(vaultKey.address), before + rent)
  assert.equal(bal(state), 0n)
  // The closed vault approves nothing.
  const dest = (await generateKeyPairSigner()).address
  const res = await send([execute(solSend(dest, SOL / 100n))])
  assert.equal(res.ok, false)
})

test('every order burns 69 BBLX; the fee payer can be the vault key and close its own vault', async () => {
  // The last test closed the vault, so this one uses its own.
  const k = await generateKeyPairSigner(), s2 = k.address
  svm.warpToSlot(60n)
  svm.setAccount({ address: s2, data: new Uint8Array(gate.STATE_LEN), executable: false, lamports: lamports(SOL), programAddress: lean, space: BigInt(gate.STATE_LEN) })
  assert.ok((await send([gate.initIx({ lean, state: k, vaultKey: relayer, network, mldsaPublicKey: mldsa.publicKey })])).ok)
  for (let i = 0; i < gate.PREPARE_STEPS; i++) assert.ok((await send([gate.prepareIx({ lean, state: s2, scratch })])).ok)
  const v = await gate.addresses(executor, s2)
  const open = await prepareOpen(svm, { executor, state: s2, authority: v.authority })
  assert.ok((await send([gate.openIx({ executor, payer: relayer, state: s2, done: v.done, ...open })])).ok)
  svm.airdrop(v.authority, lamports(SOL))
  const dest = (await generateKeyPairSigner()).address
  const d = new Uint8Array(12); const view = new DataView(d.buffer); view.setUint32(0, 2, true); view.setBigUint64(4, SOL / 100n, true)
  const move = { program: gate.SYSTEM_PROGRAM, data: d, accounts: [{ address: v.authority, signer: true, writable: true }, { address: dest, writable: true }] }
  const run = async own => {
    const order = gate.orderHash({ network, lean, state: s2, nonce: gate.nextNonce(data(s2)), expiry: 1000n, action: move })
    assert.ok((await send([gate.approveIx({ lean, scratch, state: s2, vaultKey: relayer, expiry: 1000n, action: move, signature: gate.signOrder(order, mldsa.secretKey) })])).ok)
    return send([gate.executeIx({ executor, relayer, state: s2, done: v.done, authority: v.authority, pq: v.pq, burn: own, action: move })])
  }
  const short = await giveBurnToken(svm, v.authority, BURN - 1n)
  assert.equal((await run(short)).ok, false, 'ran with less than 69')
  assert.equal(bal(dest), 0n)
  assert.equal((await run(burn)).ok, false, "burned from another vault's account")
  const full = await giveBurnToken(svm, v.authority, BURN + ONE)
  const supply = () => new DataView(data(full.mint).buffer).getBigUint64(36, true)
  const before = supply()
  assert.ok((await run(full)).ok)
  assert.equal(held(full.account), ONE)
  assert.equal(before - supply(), BURN)
  assert.equal(bal(dest), SOL / 100n)
  const rent = bal(s2)
  const order = gate.closeHash({ network, lean, state: s2, nonce: gate.nextNonce(data(s2)), expiry: 1000n })
  assert.ok((await send([gate.closeIx({ lean, scratch, state: s2, vaultKey: relayer, expiry: 1000n, signature: gate.signOrder(order, mldsa.secretKey) })])).ok)
  assert.equal(bal(s2), 0n)
  assert.ok(rent > 0n)
})
