// Solana to an EVM chain, run against Circle's own CCTP V2 programs built from github.com/circlefin/solana-cctp-contracts.
// Their settings accounts are written by hand here.
//   git clone https://github.com/circlefin/solana-cctp-contracts
//   (cd solana-cctp-contracts/programs/v2/message-transmitter-v2 && RUSTUP_TOOLCHAIN=stable cargo build-sbf)
//   (cd solana-cctp-contracts/programs/v2/token-messenger-minter-v2 && RUSTUP_TOOLCHAIN=stable cargo build-sbf)
//   CCTP_SO=solana-cctp-contracts/programs/v2/target/deploy node --test tests/bridge.test.mjs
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
import * as cctp from '../sdk/cctp.mjs'
import * as vec from '../sdk/vector.mjs'
import { sha256 } from '@noble/hashes/sha2.js'
import { LEAN_TEST_ID as lean, GUARD_TEST_ID as guard, BURN_TEST_MINT } from './lean-id.mjs'

const so = process.env.CCTP_SO
const file = p => new URL(p, import.meta.url).pathname
const SOL = 1_000_000_000n, enc = getAddressEncoder(), dec = getAddressDecoder()
const posts = [], logs = []
// The yard on Edgenet, stood in for by a list.
const yard = { async post(seed, text) { posts.push({ tx: 'post' + posts.length, time: 0, text }); return 'post' + (posts.length - 1) }, async read() { return [...posts].reverse() } }
/** Post to the yard, then let one watcher pass run it. */
const viaYard = async order => { const p = await order; const ran = await watch(); assert.equal(ran.length, 1, logs.join('\n')); return p }
let linked, svm, watch, executor, engine, keys, relayerKey, prepared, TOKEN, poolAuth, poolSol, poolTok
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
  if (!so) return
  svm = new LiteSVM()
  executor = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(lean, file('../lean/build/gate.so'))
  svm.addProgramFromFile(guard, file('../lean/build/guard.so'))
  svm.addProgramFromFile(executor, file('../program/target/deploy/bloxvault_gate.so'))
  svm.addProgramFromFile(vec.VECTOR, file('vector-bin/vector_program.so'))
  svm.addProgramFromFile(vec.MLDSA44, file('vector-bin/vector_mldsa44_program.so'))
  const scratch = (await generateKeyPairSigner()).address
  svm.setAccount({ address: scratch, data: new Uint8Array(gate.SCRATCH_LEN), executable: false, lamports: lamports(SOL), programAddress: lean, space: BigInt(gate.SCRATCH_LEN) })
  svm.warpToSlot(10n)
  // Wrapped SOL's mint exists on a real network.
  const wsolMint = new Uint8Array(82); wsolMint[44] = 9; wsolMint[45] = 1
  svm.setAccount({ address: gate.WSOL, data: wsolMint, executable: false, lamports: lamports(SOL), programAddress: gate.TOKEN_PROGRAM, space: 82n })
  relayerKey = await generateKeyPairSigner()
  svm.airdrop(relayerKey.address, lamports(SOL))
  keys = await keysFromSeed(new Uint8Array(32).fill(5))
  setupCircle()
  const config = { network: 'devnet', usdcMint: USDC, lean, executor, guard, scratch, burnMint: BURN_TEST_MINT, relayer: relayerKey.address, pool: null }
  const relayer = makeRelayer({ chain, signer: relayerKey, lean, executor })
  const quote = async q => {
    if (q.taker !== prepared.buyer) return route(q)
    // The stand-in at Jupiter's address, in the shape of Jupiter's build answer.
    const { swap } = prepared
    return { outAmount: String(BOUGHT), otherAmountThreshold: String(BOUGHT), swapInstruction: { programId: gate.JUPITER, data: Buffer.from(swap.data).toString('base64'), accounts: swap.accounts.map(a => ({ pubkey: a.address, isSigner: !!a.signer, isWritable: !!a.writable })) } }
  }
  engine = createVaultEngine({ config, chain, quote, yard })
  linked = createVaultEngine({ config: { ...config, vector: true }, chain, quote, yard })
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


const USDC = cctp.USDC_MINT.devnet, XLAYER = cctp.DOMAIN.xlayer, EVM = '0x00000000000000000000000000000000001a2b3c'
// Without Circle's programs these are skipped.
const it = so ? test : name => test(name, { skip: 'set CCTP_SO to run the bridge tests' }, () => {})
const u = (n, v) => Uint8Array.from({ length: n }, (_, i) => Number(BigInt(v) >> BigInt(8 * i) & 255n))
const key = a => enc.encode(a)
const filler = cctp.TOKEN_MESSENGER // any non-zero key
function put(owner, address, name, ...parts) {
  const data = Uint8Array.from([...sha256(new TextEncoder().encode('account:' + name)).subarray(0, 8), ...parts.flatMap(p => [...p])])
  svm.setAccount({ address, data, executable: false, lamports: lamports(SOL), programAddress: owner, space: BigInt(data.length) })
}
let local
async function setupCircle() {
  svm.addProgramFromFile(cctp.MESSAGE_TRANSMITTER, so + '/message_transmitter_v2.so')
  svm.addProgramFromFile(cctp.TOKEN_MESSENGER, so + '/token_messenger_minter_v2.so')
  const mt = cctp.MESSAGE_TRANSMITTER, tm = cctp.TOKEN_MESSENGER
  const pda = async (p, ...seeds) => getProgramDerivedAddress({ programAddress: p, seeds })
  const [transmitter] = await pda(mt, 'message_transmitter')
  put(mt, transmitter, 'MessageTransmitter', key(filler), new Uint8Array(32), key(filler), key(filler), [0], u(4, 5), u(4, 1), u(4, 1), u(4, 1), key(filler), u(8, 8000))
  const [, authorityBump] = await pda(tm, 'sender_authority')
  const [messenger] = await pda(tm, 'token_messenger')
  put(tm, messenger, 'TokenMessenger', key(filler), key(filler), new Uint8Array(32), u(4, 1), [authorityBump], key(filler), key(filler), u(4, 0))
  const [remote] = await pda(tm, 'remote_token_messenger', String(XLAYER))
  put(tm, remote, 'RemoteTokenMessenger', u(4, XLAYER), key(filler))
  const [minter, minterBump] = await pda(tm, 'token_minter')
  put(tm, minter, 'TokenMinter', key(filler), key(filler), [0], [minterBump])
  const [token, bump] = await pda(tm, 'local_token', key(USDC))
  local = token
  put(tm, token, 'LocalToken', key(filler), key(USDC), u(8, 10_000_000_000n), u(8, 0), u(8, 0), u(16, 0), u(16, 0), [bump], [0])
  const mint = new Uint8Array(82); mint.set(u(8, 1_000_000_000_000n), 36); mint[44] = 6; mint[45] = 1
  svm.setAccount({ address: USDC, data: mint, executable: false, lamports: lamports(SOL), programAddress: gate.TOKEN_PROGRAM, space: 82n })
}
let vault, usdc
const held = () => new DataView(account(usdc).data.buffer).getBigUint64(64, true)
/** The message Circle's program recorded for the newest order. */
function message() {
  const x = [...seen].map(a => account(a)).filter(x => x && x.owner === cctp.MESSAGE_TRANSMITTER && x.data.length === cctp.EVENT_LEN)
  return x.map(x => x.data)
}
function check(data, amount, maxFee) {
  const m = data.subarray(52), be = (b) => BigInt('0x' + Buffer.from(b).toString('hex'))
  assert.equal(be(m.subarray(4, 8)), 5n)                 // from Solana
  assert.equal(be(m.subarray(8, 12)), BigInt(XLAYER))    // to X Layer
  const body = m.subarray(148)
  assert.deepEqual(body.subarray(36, 68), cctp.evmRecipient(EVM))
  assert.equal(be(body.subarray(68, 100)), amount)
  assert.equal(be(body.subarray(132, 164)), maxFee)
  assert.deepEqual(body.subarray(228), cctp.FORWARD_HOOK)
}

it('open the vault and give it USDC and SOL', async () => {
  svm.airdrop(keys.vaultKey.address, lamports(SOL / 5n))
  vault = await engine.open(keys)
  usdc = await ataOf(vault.authority, USDC, gate.TOKEN_PROGRAM)
  seen.add(usdc)
  putToken(usdc, USDC, vault.authority, 100_000_000n)
  await giveBurnToken(svm, vault.authority, 1000n * ONE)
})

it('bridge refuses what can not work, before anything is signed', async () => {
  const go = (o) => engine.bridge(keys, { domain: XLAYER, evm: EVM, amount: 10_000_000n, maxFee: 60_000n, ...o }, 'self')
  await assert.rejects(go({}), /a little SOL/)
  svm.airdrop(vault.authority, lamports(SOL / 10n))
  await assert.rejects(go({ amount: 200_000_000n }), /does not hold/)
  await assert.rejects(go({ amount: 60_000n }), /more than the bridge fee/)
  await assert.rejects(go({ evm: '0x1234' }), /not an EVM address/)
})

it('run it yourself: Circle burns the USDC and records the message for X Layer', async () => {
  const before = held(), sol = bal(vault.authority)
  await engine.bridge(keys, { domain: XLAYER, evm: EVM, amount: 10_000_000n, maxFee: 60_000n }, 'self')
  assert.equal(before - held(), 10_000_000n)
  const [data] = message()
  check(data, 10_000_000n, 60_000n)
  console.log(`  the vault paid ${Number(sol - bal(vault.authority)) / 1e9} SOL (rent of the message account)`)
})

it('post to the yard: anyone runs it and is paid', async () => {
  const before = held(), runner = bal(relayerKey.address)
  const p = await viaYard(engine.bridge(keys, { domain: XLAYER, evm: EVM, amount: 5_000_000n, maxFee: 60_000n }, 'yard'))
  assert.equal(before - held(), 5_000_000n)
  assert.ok(bal(relayerKey.address) > runner)
  assert.equal(await engine.status(keys, p), 'done')
})

it('a changed post moves nothing', async () => {
  const before = held()
  const p = await engine.bridge(keys, { domain: XLAYER, evm: EVM, amount: 5_000_000n, maxFee: 60_000n }, 'yard')
  const post = decodePost(posts.at(-1).text)
  const data = post.action.data.slice(); data[20 + 31] ^= 1 // another recipient
  posts.at(-1).text = encodePost({ ...post, network: post.network, action: { ...post.action, data } })
  assert.equal((await watch()).length, 0)
  posts.at(-1).text = p.post
  assert.equal(held(), before)
})

it('after upgrading to Vector the same vault bridges, run by itself and from the yard', async () => {
  svm.airdrop(keys.vaultKey.address, lamports(SOL))
  svm.airdrop(vault.authority, lamports(SOL / 10n))
  await giveBurnToken(svm, vault.authority, 1000n * ONE)
  await linked.upgrade(keys)
  assert.equal((await linked.find(keys)).linked, true)
  for (const mode of ['self', 'yard']) {
    const before = held()
    const p = linked.bridge(keys, { domain: XLAYER, evm: EVM, amount: 5_000_000n, maxFee: 60_000n }, mode)
    await (mode === 'yard' ? viaYard(p) : p)
    assert.equal(before - held(), 5_000_000n, mode)
  }
})
