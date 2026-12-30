// Both programs in LiteSVM: the Lean program approves, the executor carries out.
// Build first: npm run build:lean && npm run build:program
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
  getAddressEncoder, getBase64EncodedWireTransaction, AccountRole,
} from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { LEAN_TEST_ID as lean, GUARD_TEST_ID as guard } from './lean-id.mjs'

const file = p => new URL(p, import.meta.url).pathname
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', SOL = 1_000_000_000n
const enc = getAddressEncoder(), network = gate.NETWORK.devnet
let svm, executor, relayer, vaultKey, stateKey, mldsa, state, authority, done, mint, vaultToken, destToken, otherToken, size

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
const approved = () => new DataView(data(state).buffer).getBigUint64(36504, true)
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
  return gate.approveIx({ lean, state, vaultKey: by, expiry, fee, action, signature: gate.signOrder(order, key.secretKey) })
}
const execute = (action, by = relayer) => gate.executeIx({ executor, relayer: by, state, done, authority, action })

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
  svm.addProgramFromFile(guard, file('../lean/build/guard.so'))
  svm.addProgramFromFile(executor, file('../program/target/deploy/bloxvault_gate.so'))
  ;[relayer, vaultKey, stateKey] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))
  state = stateKey.address
  svm.airdrop(relayer.address, lamports(100n * SOL))
  mldsa = gate.newKey(new Uint8Array(32).fill(7))
  svm.warpToSlot(10n)
  ;({ authority, done } = await gate.addresses(executor, state))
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
    const p = await send([gate.prepareIx({ lean, state })])
    assert.ok(p.ok, `step ${i}: ${p.err}\n${p.logs}`)
  }
  const o = await send([gate.openIx({ executor, payer: relayer, state, done })])
  assert.ok(o.ok, o.err + o.logs)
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
