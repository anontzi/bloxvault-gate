// The vault a page or a script drives: keys from the 24 words, opening, sending, swapping and closing.
// Everything on chain goes through `chain` (an RPC) and swap routes through `quote`. An order is either run by the
// owner (`self`) or posted to the open relay `yard`, where anyone can run it.
import {
  address, pipe, createKeyPairSignerFromPrivateKeyBytes, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageConfig, appendTransactionMessageInstructions,
  signTransactionMessageWithSigners, getBase64EncodedWireTransaction, getProgramDerivedAddress, getAddressEncoder, AccountRole,
} from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import * as gate from './index.mjs'
import * as vec from './vector.mjs'
import { encodePost, decodePost, executionOf } from './yard.mjs'
import { createAtaIx } from './client.mjs'
import { bridgeAction, EVENT_LEN, USDC_MINT } from './cctp.mjs'
import { perpsRequest, readPosition, MARKETS, MIN_COLLATERAL, MAX_LEVERAGE, RENT_ROOM } from './perps.mjs'

export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
export const ORDER_FEE = 1_000_000n          // a yard order pays this to whoever runs it, plus the rent of any account created
export const YARD_SLOTS = 1500n              // how long a posted order stays good (about 10 minutes)
export const SETUP_MIN = 1_000_000n          // SOL the setup address needs to send an approval (it stays rent exempt)
export const SLIPPAGE_BPS = 100
export const MAX_SLIPPAGE_BPS = 500
/** Jupiter's "slippage tolerance exceeded" (6001), as the RPC reports it before or after sending. */
export const isSlippage = e => /"Custom":6001\b|custom program error: 0x1771\b/i.test(String(e?.message))
const priceMoved = () => Object.assign(new Error('the price moved too fast: nothing was swapped'), { priceMoved: true })
const BURN = 69n, VALID_SLOTS = 150n, MAX_TX = 4096
const enc = getAddressEncoder()
const text = new TextEncoder()
const derive = async (label, seed, extra = []) => createKeyPairSignerFromPrivateKeyBytes(sha256(Uint8Array.from([...text.encode(label), ...seed, ...extra])))
const u64le = (d, at) => new DataView(d.buffer, d.byteOffset).getBigUint64(at, true)
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))

/** The 32 bytes behind the 24 words give both keys: ML-DSA-44 approves, the Ed25519 vault key signs. */
export async function keysFromSeed(seed) {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes')
  return { seed, mldsa: gate.newKey(seed), vaultKey: await derive('bloxvault-v3 vault key', seed) }
}

export const ataOf = async (owner, mint, tokenProgram) =>
  (await getProgramDerivedAddress({ programAddress: gate.ATA_PROGRAM, seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)] }))[0]

/** config = { network, lean, executor, guard, scratch, burnMint, pool, vector }. `yard` = { post(seed, text), read() }.
 * `vector: true` once the executor knows Blueshift's Vector: new vaults then open with it (a few transactions instead
 * of some twenty) and old ones can move to it with `upgrade`. */
/** How long an order that waits for a checkpoint stays good: more than the 24 hour fallback even at 200 ms slots. */
export const CHECKPOINT_SLOTS = 864_000n

export function createVaultEngine({ config, chain, quote, yard, wait = () => Promise.resolve() }) {
  const { lean, executor, guard, scratch, burnMint } = config
  const network = gate.NETWORK[config.network]

  let mintInfo
  const mint = async m => {
    const a = await chain.account(m)
    if (!a) throw new Error('that token does not exist')
    return { mint: address(m), tokenProgram: address(a.owner), decimals: a.data[44] }
  }
  const burnToken = async () => (mintInfo ||= await mint(burnMint))
  const tokens = async account => { const a = await chain.account(account); return a ? u64le(a.data, 64) : null }
  const lamportsOf = async a => (await chain.account(a))?.lamports ?? 0n

  /** The vault of these keys: the first state key not used up yet. */
  async function find(keys) {
    for (let index = 0; index < 32; index++) {
      const stateKey = await derive('bloxvault-v3 state', keys.seed, [index])
      const state = stateKey.address
      const acc = await chain.account(state)
      const { authority, done } = await gate.addresses(executor, state)
      const { pq } = await gate.addresses(executor, state)
      const at = { index, stateKey, state, authority, done, pq, checkpoint: gate.readMode(executor, await chain.account(pq)).on }
      // A linked vault keeps its approvals in `done`, and no longer needs a state account.
      const linked = gate.readLinked(executor, await chain.account(done))
      if (linked) {
        if (linked.closed) continue
        return { ...at, status: 'open', step: gate.PREPARE_STEPS, nonce: linked.number, linked: true }
      }
      if (acc && acc.owner === lean && acc.data.length === gate.STATE_LEN) {
        const step = Number(u64le(acc.data, 56)), opened = !!(await chain.account(done))
        return { ...at, status: opened ? 'open' : 'opening', step, nonce: u64le(acc.data, 48) }
      }
      // No state account but a history: this state key was closed, never use it again.
      if (!(await chain.used(state))) return { ...at, status: 'new', step: 0, nonce: 0n }
    }
    throw new Error('this key has used up its 32 vaults')
  }

  /** What a vault holds: SOL, BBLX and every other token account of its address. */
  async function holdings(vault) {
    const burn = await burnToken()
    const list = await chain.tokens(vault.authority)
    const bblx = list.filter(t => t.mint === burn.mint).reduce((s, t) => s + t.amount, 0n)
    return { sol: await lamportsOf(vault.authority), bblx, burnPerOrder: BURN * 10n ** BigInt(burn.decimals), tokens: list.filter(t => t.mint !== burn.mint && t.amount > 0n) }
  }

  // ---- transactions the vault key pays for itself (setting up and closing) ----
  async function signed(keys, instructions, cu = 1_400_000) {
    const blockhash = await chain.blockhash()
    return getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(pipe(
      createTransactionMessage({ version: 1 }),
      m => setTransactionMessageFeePayerSigner(keys.vaultKey, m),
      m => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      m => setTransactionMessageConfig({ computeUnitLimit: cu, loadedAccountsDataSizeLimit: 40 * 1024 * 1024 }, m),
      m => appendTransactionMessageInstructions(instructions, m))))
  }
  const own = async (keys, instructions, { cu } = {}) => chain.send(await signed(keys, instructions, cu))

  // ---- Vector: the ML-DSA key's own account ----
  const vectorOf = keys => vec.vectorAddress(keys.mldsa.publicKey)
  const readVector = async keys => vec.readVector(await chain.account(await vectorOf(keys)))
  /** Create the key's Vector account if it is not there. One transaction, paid by the setup address. */
  async function register(keys) {
    if (await readVector(keys)) return
    await own(keys, vec.registerIxs({ payer: keys.vaultKey, vector: await vectorOf(keys), publicKey: keys.mldsa.publicKey }), { cu: vec.REGISTER_CU })
    if (!await readVector(keys)) throw new Error('the Vector account was not finished')
  }
  /** `instructions` with the ML-DSA key's Verify and Vector's Advance in front. */
  async function withVector(keys, instructions) {
    const account = await readVector(keys)
    if (!account) throw new Error('this vault has no Vector account')
    return vec.signedByVector({ vector: await vectorOf(keys), nonce: account.nonce, secretKey: keys.mldsa.secretKey,
      feePayer: keys.vaultKey.address, validUntil: await chain.slot() + VALID_SLOTS, instructions })
  }

  /** SOL the vault key needs before a new vault can be opened. */
  async function openCost(keys) {
    // With `keys`, a Vector account that a first try already paid for is not counted again.
    if (config.vector) return (keys && await readVector(keys) ? 0n : await chain.rent(vec.VECTOR_LEN)) + await chain.rent(gate.LINKED_LEN) + await chain.rent(300) + gate.BUY_LAMPORTS + 15_000_000n
    const rent = await chain.rent(gate.STATE_LEN) + await chain.rent(8) + await chain.rent(300)
    return rent + gate.BUY_LAMPORTS + 15_000_000n   // accounts made and closed again while opening, and fees
  }

  /** Make (or finish making) the vault: state account, ML-DSA key, and the BBLX bought with 0.02 SOL. */
  async function open(keys, progress = () => {}) {
    let vault = await find(keys)
    if (vault.status === 'open') return vault
    const { state, stateKey, authority, done } = vault
    const payer = keys.vaultKey
    const viaVector = config.vector && vault.status === 'new'
    if (vault.status === 'new') {
      const need = await openCost(), have = await lamportsOf(payer.address)
      // A first try may have paid for the Vector account already.
      const paid = viaVector && await readVector(keys) ? await chain.rent(vec.VECTOR_LEN) : 0n
      if (have < need - paid) throw Object.assign(new Error('not enough SOL to open the vault'), { need: need - paid, have, address: payer.address })
    }
    if (viaVector) { progress('create', 0); await register(keys) }
    else if (vault.status === 'new') {
      progress('create', 0)
      const rent = await chain.rent(gate.STATE_LEN)
      const create = new Uint8Array(52), v = new DataView(create.buffer)
      v.setBigUint64(4, rent, true); v.setBigUint64(12, BigInt(gate.STATE_LEN), true); create.set(enc.encode(lean), 20)
      await own(keys, [
        { programAddress: gate.SYSTEM_PROGRAM, data: create, accounts: [payer, stateKey].map(s => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })) },
        gate.initIx({ lean, state: stateKey, vaultKey: payer, network, mldsaPublicKey: keys.mldsa.publicKey })])
      vault = await find(keys)
    }
    for (let step = viaVector ? gate.PREPARE_STEPS : vault.step; step < gate.PREPARE_STEPS; step++) {
      progress('prepare', step)
      await own(keys, [gate.prepareIx({ lean, state, scratch })])
    }
    progress('buy', gate.PREPARE_STEPS)
    const burn = await burnToken()
    const { buyer, wsol } = await gate.buyerOf(executor, state)
    const vaultAccount = await ataOf(authority, burn.mint, burn.tokenProgram), passing = await ataOf(buyer, burn.mint, burn.tokenProgram)
    const q = await quote({ inputMint: gate.WSOL, outputMint: burn.mint, amount: String(gate.BUY_LAMPORTS), taker: buyer, slippageBps: '500', maxAccounts: '40', wrapAndUnwrapSol: 'false', transactionVersion: '1', dexes: 'Pump.fun Amm' })
    const ata = (owner, m, account, tokenProgram) => createAtaIx({ payer, owner, mint: m, account, tokenProgram })
    const fund = new Uint8Array(12), f = new DataView(fund.buffer)
    f.setUint32(0, 2, true); f.setBigUint64(4, 10_000_000n, true)
    await own(keys, [
      ata(authority, burn.mint, vaultAccount, burn.tokenProgram), ata(buyer, burn.mint, passing, burn.tokenProgram), ata(buyer, gate.WSOL, wsol, gate.TOKEN_PROGRAM),
      // The exchange charges the buyer rent for an account of its own; what is left comes back in the same open.
      { programAddress: gate.SYSTEM_PROGRAM, data: fund, accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, { address: buyer, role: AccountRole.WRITABLE }] },
    ])
    const opening = {
      executor, payer, state, done, buyer, wsol, passing, burn: { ...burn, account: vaultAccount }, pool: config.pool,
      swap: { data: b64(q.swapInstruction.data), accounts: q.swapInstruction.accounts.map(a => ({ address: address(a.pubkey), signer: a.isSigner, writable: a.isWritable })) },
    }
    await own(keys, [viaVector ? gate.openLinkedIx({ ...opening, stateKey, vector: await vectorOf(keys) }) : gate.openIx(opening)])
    return find(keys)
  }

  // ---- orders: approved with ML-DSA and the vault key, then run by the owner or by anyone from the yard ----
  async function newAccounts(create) {
    let rent = 0n
    const missing = []
    for (const c of create) {
      const a = await ataOf(c.owner, c.mint, c.tokenProgram)
      if (await chain.account(a)) continue
      rent += await chain.rent(c.tokenProgram === TOKEN_2022_PROGRAM ? 300 : 165)
      missing.push({ ...c, account: a })
    }
    return { rent, missing }
  }

  /** The fee an order signs. Run by yourself it only pays back the rent you front; from the yard it also pays the runner. */
  const feeFor = (mode, rent) => mode === 'self' ? rent : ORDER_FEE + rent

  async function setupCheck(keys, extra = 0n) {
    const have = await lamportsOf(keys.vaultKey.address), need = SETUP_MIN + extra
    if (have < need) throw Object.assign(new Error('your setup address needs a little more SOL'), { need, have, address: keys.vaultKey.address })
  }

  /** The approval: a Lean instruction, or for a linked vault one that a Vector Verify and Advance must go with.
   * Returns a function that gives the instructions to send, with `rest` after them in the same transaction. */
  async function approved(keys, vault, action, fee, expiry) {
    if (vault.linked) {
      const approve = gate.approveLinkedIx({ executor, state: vault.state, done: vault.done, vaultKey: keys.vaultKey, vector: await vectorOf(keys), expiry, fee, action })
      return (rest = []) => withVector(keys, [approve, ...rest])
    }
    const digest = gate.orderHash({ network, lean, state: vault.state, nonce: vault.nonce, expiry, fee, action })
    const approve = gate.approveIx({ lean, scratch, state: vault.state, vaultKey: keys.vaultKey, expiry, fee, action, signature: gate.signOrder(digest, keys.mldsa.secretKey) })
    return async (rest = []) => [approve, ...rest]
  }

  /** Carry an approved order out yourself: the setup address pays the network fee and gets the order's fee. */
  async function runSelf(keys, post, approval) {
    const burn = await burnToken()
    const run = await executionOf({ post, payer: keys.vaultKey, executor, guard, burn, chain })
    if (approval) {
      // One transaction when it fits, else the approval goes first.
      const both = await signed(keys, await approval(run)).catch(() => null)
      if (both && atob(both).length <= MAX_TX) return chain.send(both)
      await own(keys, await approval()); await wait()
    }
    return own(keys, run)
  }

  /** `mode` 'self': approve and run now. `mode` 'yard': approve, then post it for anyone to run. */
  /** While the vault has checkpoint mode on, an order that is not `instant` is queued with its approval and runs only
   * after a newer checkpoint (or 24 hours): `mode` 'self' then returns it pending, to run later with `runPosted`. */
  async function order(keys, action, { create = [], mode = 'yard', extra, instant = false, extraRent = 0n } = {}) {
    const vault = await find(keys)
    if (vault.status !== 'open') throw new Error('open the vault first')
    const burn = await burnToken()
    const account = await ataOf(vault.authority, burn.mint, burn.tokenProgram)
    if ((await tokens(account) ?? 0n) < BURN * 10n ** BigInt(burn.decimals)) throw new Error('the vault needs 69 BBLX for this order: send BBLX to it first')
    const { rent } = await newAccounts(create)
    const fee = feeFor(mode, rent + extraRent)
    const waits = vault.checkpoint && !(instant && fee <= gate.INSTANT_FEE)
    await setupCheck(keys, mode === 'self' ? rent + extraRent : 0n)
    const expiry = await chain.slot() + (waits ? CHECKPOINT_SLOTS : mode === 'self' ? VALID_SLOTS : YARD_SLOTS)
    // The approval takes the next order number; the post and the program's `done` account speak of that one.
    const number = vault.nonce + 1n
    const text = encodePost({ network: config.network, state: vault.state, nonce: number, expiry, fee, action, create, extra })
    const approve = await approved(keys, vault, action, fee, expiry)
    if (mode === 'self' && !waits) return { signature: await runSelf(keys, decodePost(text), approve), fee }
    // Queued in the same transaction, so the wait starts with the approval.
    await own(keys, await approve(waits ? [gate.queueIx({ executor, state: vault.state, done: vault.done, pq: vault.pq })] : []))
    const pending = { nonce: number, expiry, fee, post: text, ...(waits && { waits }) }
    if (mode === 'self') return pending
    try { return { ...pending, yardTx: await yard.post(keys.seed, text) } }
    catch (e) { throw Object.assign(new Error('approved, but the yard did not take it: ' + e.message), { pending }) }
  }

  /** Where a posted order stands: 'done' (it ran), 'replaced' (a newer approval took its place), 'expired' or 'waiting'. */
  async function status(keys, pending) {
    const vault = await find(keys)
    if (vault.status !== 'open') return 'done'
    const record = await chain.account(vault.done)
    if (u64le(record.data, 0) >= BigInt(pending.nonce)) return 'done'
    if (vault.nonce > BigInt(pending.nonce)) return 'replaced'
    return await chain.slot() > BigInt(pending.expiry) ? 'expired' : 'waiting'
  }
  /** Post the same approved order again (when the yard did not take it). */
  const repost = (keys, pending) => yard.post(keys.seed, pending.post)
  /** Nobody ran it yet: run it yourself. */
  const runPosted = async (keys, pending) => ({ signature: await runSelf(keys, decodePost(pending.post)) })

  /** Turn checkpoint mode on or off. Turning it off waits for a checkpoint like any other order. */
  async function setCheckpointMode(keys, on, mode = 'yard') {
    const vault = await find(keys)
    const extraRent = on && !await chain.account(vault.pq) ? await chain.rent(gate.PQ_LEN) : 0n
    return order(keys, gate.checkpointModeAction(executor, on), { mode, extraRent })
  }

  /** The approved order that has not run yet, if any: a new approval would replace it. With checkpoint mode on,
   * `ready` says whether it can run now, and `fallbackAt` (unix seconds) when it can without a checkpoint. */
  async function waiting(keys) {
    const vault = await find(keys)
    if (vault.status !== 'open') return null
    const record = await chain.account(vault.done)
    let approval = gate.readLinked(executor, record)
    if (!approval) {
      const state = (await chain.account(vault.state)).data
      if (u64le(state, 20608) !== 1n) return null
      approval = { expiry: u64le(state, 20616) }
    }
    if (u64le(record.data, 0) >= vault.nonce || await chain.slot() > approval.expiry) return null
    const seen = gate.readMode(executor, await chain.account(vault.pq))
    if (!seen.on) return { nonce: vault.nonce, ready: true }
    const queued = seen.number === vault.nonce, latest = gate.checkpointSlot(await chain.account(gate.AFTERGLOW_LATEST))
    const fallbackAt = queued ? Number(seen.time) + gate.FALLBACK_SECONDS : null
    return { nonce: vault.nonce, queued, queuedSlot: seen.slot, checkpointSlot: latest, fallbackAt, ready: queued && (latest > seen.slot || Date.now() / 1000 >= fallbackAt) }
  }

  const authoritySigner = (authority, writable) => ({ address: authority, signer: true, writable })

  async function sendSol(keys, to, amount, mode) {
    const { authority } = await find(keys)
    const data = new Uint8Array(12), v = new DataView(data.buffer)
    v.setUint32(0, 2, true); v.setBigUint64(4, amount, true)
    return order(keys, { program: gate.SYSTEM_PROGRAM, data, accounts: [authoritySigner(authority, true), { address: address(to), writable: true }] }, { mode })
  }

  async function sendToken(keys, tokenMint, to, amount, mode) {
    const { authority } = await find(keys)
    const m = await mint(tokenMint)
    const from = await ataOf(authority, m.mint, m.tokenProgram), dest = await ataOf(address(to), m.mint, m.tokenProgram)
    const data = new Uint8Array(10), v = new DataView(data.buffer)
    data[0] = 12; v.setBigUint64(1, amount, true); data[9] = m.decimals   // TransferChecked
    return order(keys, { program: m.tokenProgram, data, accounts: [{ address: from, writable: true }, { address: m.mint }, { address: dest, writable: true }, authoritySigner(authority, false)] },
      { mode, create: [{ owner: address(to), mint: m.mint, tokenProgram: m.tokenProgram }] })
  }

  /** What a bridge order costs the vault in SOL: the fee it signs, and the rent of Circle's message account. */
  async function bridgeCost(mode = 'yard') {
    return { fee: feeFor(mode, 0n), rent: await chain.rent(EVENT_LEN) }
  }

  /** Send the vault's USDC to `evm` on another chain. `maxFee` is in USDC units, from Circle's quote (see cctp.mjs). */
  async function bridge(keys, { domain, evm, amount, maxFee }, mode) {
    const vault = await find(keys)
    if (vault.status !== 'open') throw new Error('open the vault first')
    const mint = address(config.usdcMint ?? USDC_MINT[config.network])
    if (amount <= maxFee) throw new Error('the amount must be more than the bridge fee')
    if ((await tokens(await ataOf(vault.authority, mint, gate.TOKEN_PROGRAM)) ?? 0n) < amount) throw new Error('the vault does not hold that much USDC')
    const { fee, rent } = await bridgeCost(mode), have = await lamportsOf(vault.authority), left = have - fee - rent
    // A Solana account keeps at least its rent minimum, or nothing at all.
    if (left < 0n || left > 0n && left < await chain.rent(0)) throw Object.assign(new Error('the vault needs a little SOL for this bridge'), { need: fee + rent + await chain.rent(0), have, address: vault.authority })
    const { action, seed } = await bridgeAction({ authority: vault.authority, mint, domain, evm, amount, maxFee })
    return order(keys, action, { mode, extra: seed })
  }

  /** A price for swapping `amount` of `from` into `to` inside the vault. `gate.WSOL` stands for SOL. */
  async function price(keys, from, to, amount, slippageBps = SLIPPAGE_BPS) {
    if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > MAX_SLIPPAGE_BPS) throw new Error('slippage can be at most 5%')
    const { authority } = await find(keys)
    let j
    for (const maxAccounts of ['30', '20']) {
      j = await quote({ inputMint: from, outputMint: to, amount: String(amount), taker: authority, slippageBps: String(slippageBps), maxAccounts, wrapAndUnwrapSol: 'false', transactionVersion: '1' })
      if (j.swapInstruction.accounts.length <= 48) break
    }
    return { from, to, amount, slippageBps, out: BigInt(j.outAmount), min: BigInt(j.otherAmountThreshold), route: (j.routePlan || []).map(r => r.swapInfo.label), build: j, at: Date.now() }
  }

  async function swapAccounts(authority, from, to) {
    const list = [...(from === gate.WSOL || to === gate.WSOL ? [gate.WSOL] : []), ...[from, to].filter(m => m !== gate.WSOL)]
    return Promise.all(list.map(async m => ({ owner: authority, mint: address(m), tokenProgram: (await mint(m)).tokenProgram })))
  }

  /** The fee a token send will sign, run from the yard or by yourself. */
  async function sendTokenFee(tokenMint, to, mode = 'yard') {
    const m = await mint(tokenMint)
    return feeFor(mode, (await newAccounts([{ owner: address(to), mint: m.mint, tokenProgram: m.tokenProgram }])).rent)
  }
  /** `back` is the rent of the passing wrapped SOL account: it returns to the vault in the same order. */
  async function swapFee(keys, from, to, mode = 'yard') {
    const { authority } = await find(keys)
    const { rent, missing } = await newAccounts(await swapAccounts(authority, from, to))
    return { fee: feeFor(mode, rent), back: missing.some(c => c.mint === gate.WSOL) ? await chain.rent(165) : 0n }
  }

  /** Swap at a price from `price`. The order refuses to leave the vault with less than the shown minimum. */
  async function swap(keys, q, mode) {
    const { authority } = await find(keys)
    const from = await mint(q.from), to = await mint(q.to), burn = await burnToken()
    const create = await swapAccounts(authority, q.from, q.to)
    const solIn = from.mint === gate.WSOL, solOut = to.mint === gate.WSOL
    const inAccount = await ataOf(authority, from.mint, from.tokenProgram), outAccount = await ataOf(authority, to.mint, to.tokenProgram)
    const sol = solIn || solOut
    const burned = m => m === burn.mint ? BURN * 10n ** BigInt(burn.decimals) : 0n
    const s = q.build.swapInstruction
    const action = {
      program: address(s.programId), data: b64(s.data),
      accounts: s.accounts.map(a => ({ address: address(a.pubkey), signer: a.isSigner, writable: a.isWritable })),
      ...(sol && { wrap: solIn ? q.amount : 0n, unwrap: true, wsol: await gate.wsolAccount(authority) }),
      guard,
    }
    // What must arrive and what must stay. A floor is on one of the route's own accounts.
    const floors = []
    const inRoute = a => action.accounts.some(x => x.address === a)
    if (!solOut && inRoute(outAccount)) floors.push({ account: outAccount, atLeast: (await tokens(outAccount) ?? 0n) + q.min - burned(to.mint) })
    if (!solIn && inRoute(inAccount)) floors.push({ account: inAccount, atLeast: (await tokens(inAccount) ?? 0n) - q.amount - burned(from.mint) })
    if (floors.length) action.floors = floors
    // Checkpoint mode: a swap skips the wait only if it must leave the vault with more of what it buys.
    const vault = await find(keys)
    let instant = false
    if (vault.checkpoint) {
      if (solOut && inRoute(action.wsol) && !floors.some(f => f.account === action.wsol)) {
        floors.push({ account: action.wsol, atLeast: (await tokens(action.wsol) ?? 0n) + q.min })
        action.floors = floors
      }
      instant = q.min > burned(to.mint) && floors.some(f => f.account === (solOut ? action.wsol : outAccount))
    }
    return order(keys, action, { create, mode, instant })
  }

  /** `swap`, and if the price moved past the limit, one more try at a new price with the same slippage. The new
   * minimum may be at most 1% under the one first shown; `onRetry` gets the new price before it is sent. */
  async function swapWithRetry(keys, q, mode, onRetry) {
    try { return await swap(keys, q, mode) }
    catch (e) { if (!isSlippage(e)) throw e }
    const next = await price(keys, q.from, q.to, q.amount, q.slippageBps)
    if (next.min * 100n < q.min * 99n) throw priceMoved()
    await onRetry?.(next)
    try { return await swap(keys, next, mode) }
    catch (e) { throw isSlippage(e) ? priceMoved() : e }
  }

  // ---- Jupiter Perps: SOL, ETH and BTC ----
  const usdcMint = () => address(config.usdcMint ?? USDC_MINT[config.network])

  /** A market's price in USDC (6 decimals). */
  async function perpsPrice(keys, market = 'sol') {
    const m = MARKETS[market]
    if (!m) throw new Error('market is sol, eth or btc')
    return (await price(keys, m.mint, usdcMint(), m.sample)).out * 10n ** BigInt(m.decimals) / m.sample
  }

  /** The market's price, this vault's two positions in it, and every position open in any market (each with its price). */
  async function perps(keys, market = 'sol') {
    const { authority } = await find(keys)
    const all = await Promise.all(Object.keys(MARKETS).flatMap(m => ['long', 'short'].map(side => readPosition(chain, authority, side, m))))
    const here = all.filter(p => p.market === market), open = all.filter(p => p.size)
    const priceNow = await perpsPrice(keys, market)
    const prices = { [market]: priceNow }
    for (const m of new Set(open.map(p => p.market))) prices[m] ??= await perpsPrice(keys, m)
    return { market, price: priceNow, long: here[0], short: here[1], open: open.map(p => ({ ...p, now: prices[p.market] })),
      usdc: await tokens(await ataOf(authority, usdcMint(), gate.TOKEN_PROGRAM)) ?? 0n }
  }

  /** What a request needs in the vault's SOL: the fee it signs and the room for Jupiter's accounts. */
  async function perpsCost(mode = 'yard') {
    const fee = feeFor(mode, 0n)
    return { fee, rent: RENT_ROOM, need: fee + RENT_ROOM + await chain.rent(0) }
  }

  async function perpsOrder(keys, change, { side, market = 'sol', collateral, size }, mode) {
    const vault = await find(keys)
    if (vault.status !== 'open') throw new Error('open the vault first')
    const mint = usdcMint(), now = await perps(keys, market)
    if (change === 'open') {
      if (now[side].size) throw new Error(`a ${side} is already open: close it first`)
      if (collateral < MIN_COLLATERAL) throw new Error('Jupiter needs at least 10 USDC to open a position')
      if (size < collateral * 11n / 10n || size > collateral * BigInt(MAX_LEVERAGE)) throw new Error(`leverage is 1.1x to ${MAX_LEVERAGE}x`)
      if (now.usdc < collateral) throw new Error('the vault does not hold that much USDC')
    } else if (!now[side].size) throw new Error(`there is no open ${side}`)
    const { fee, need } = await perpsCost(mode), sol = await lamportsOf(vault.authority)
    if (sol < need) throw Object.assign(new Error('the vault needs a little SOL for this order'), { need, have: sol, address: vault.authority })
    const r = await perpsRequest(change, { authority: vault.authority, side, market, mint, collateral, size, price: now.price })
    r.action.floors = [{ account: r.funds, atLeast: change === 'open' ? now.usdc - collateral : now.usdc }, { account: vault.authority, atLeast: sol - RENT_ROOM - fee }]
    r.action.guard = guard
    // A close pays out to this token account, so it has to exist.
    const create = change === 'close' ? [{ owner: vault.authority, mint, tokenProgram: gate.TOKEN_PROGRAM }] : []
    // A request belongs to the vault and pays back into it, so it does not wait for a checkpoint.
    return { ...await order(keys, r.action, { create, mode, instant: true }), request: r.request }
  }
  const perpOpen = (keys, o, mode) => perpsOrder(keys, 'open', o, mode)
  const perpClose = (keys, o, mode) => perpsOrder(keys, 'close', o, mode)
  /** True while Jupiter's keeper has not filled or refused the request. */
  const perpPending = async request => !!(await chain.account(request))

  /** What `upgrade` takes from the setup address: the Vector account's rent, the larger `done` account and fees.
   * Closing the old state account afterwards gives its rent back. */
  async function upgradeCost(keys) {
    const vector = await readVector(keys) ? 0n : await chain.rent(vec.VECTOR_LEN)
    return vector + await chain.rent(gate.LINKED_LEN) - await chain.rent(8) + SETUP_MIN
  }

  /** Move an open vault to Vector: same address, same funds. The order is approved the old way one last time. It
   * burns 69 BBLX like any order. With checkpoint mode on it is queued, and `runPosted` carries it out later. */
  async function upgrade(keys, progress = () => {}) {
    const vault = await find(keys)
    if (vault.status !== 'open') throw new Error('open the vault first')
    if (vault.linked) return { done: true }
    const need = await upgradeCost(keys), have = await lamportsOf(keys.vaultKey.address)
    if (have < need) throw Object.assign(new Error('your setup address needs more SOL to upgrade'), { need, have, address: keys.vaultKey.address })
    progress('register')
    await register(keys)
    progress('link')
    return order(keys, gate.linkAction(executor, await vectorOf(keys)), { mode: 'self' })
  }

  /** After an upgrade, close the old Lean state account: its rent goes back to the vault key. */
  async function reclaim(keys) {
    const vault = await find(keys)
    if (!vault.linked) throw new Error('upgrade the vault first')
    const acc = await chain.account(vault.state)
    if (!acc || acc.owner !== lean || acc.data.length !== gate.STATE_LEN) return false
    await closeState(keys, vault.state, u64le(acc.data, 48))
    return true
  }
  async function closeState(keys, state, nonce) {
    const expiry = await chain.slot() + VALID_SLOTS
    const digest = gate.closeHash({ network, lean, state, nonce, expiry })
    await own(keys, [gate.closeIx({ lean, state, scratch, vaultKey: keys.vaultKey, expiry, signature: gate.signOrder(digest, keys.mldsa.secretKey) })])
  }

  /** Close an emptied vault: its rent goes back to the vault key. */
  async function close(keys) {
    const vault = await find(keys)
    if (vault.status === 'new') throw new Error('there is no vault to close')
    const held = await holdings(vault)
    if (held.tokens.length || held.sol > 0n || held.bblx >= held.burnPerOrder) throw new Error('move everything out of the vault first')
    if (!vault.linked) return closeState(keys, vault.state, vault.nonce)
    await reclaim(keys)
    // The Vector account belongs to the key, not to one vault: it goes with the vault, and a later vault of the same
    // words creates it again.
    const vector = await vectorOf(keys)
    await own(keys, await withVector(keys, [
      gate.closeLinkedIx({ executor, state: vault.state, done: vault.done, vaultKey: keys.vaultKey, vector }),
      vec.closeVectorIx({ vector, to: keys.vaultKey.address })]))
  }

  /** SOL sitting on the setup address (the vault key): what was sent to open, and the rent that came back. */
  const setupBalance = keys => lamportsOf(keys.vaultKey.address)

  /** Send all of it to `to`. The vault key pays the 5,000 lamport fee out of the same balance. */
  async function sweep(keys, to) {
    const amount = await setupBalance(keys) - 5_000n
    if (amount <= 0n) throw new Error('nothing to take back')
    const data = new Uint8Array(12), v = new DataView(data.buffer)
    v.setUint32(0, 2, true); v.setBigUint64(4, amount, true)
    const payer = keys.vaultKey
    await own(keys, [{ programAddress: gate.SYSTEM_PROGRAM, data, accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, { address: address(to), role: AccountRole.WRITABLE }] }], { cu: 10_000 })
    return amount
  }

  /** Send instructions that need no vault signature, paid by the setup address (collecting launch fees). */
  const fromSetup = async (keys, build) => { await setupCheck(keys); return own(keys, await build(keys.vaultKey)) }
  return { fromSetup, upgrade, upgradeCost, reclaim, find, hasAccount: async a => !!(await chain.account(a)), holdings, openCost, open, order, status, repost, runPosted, sendSol, sendToken, price, swap, swapWithRetry, bridge, bridgeCost, close, setupBalance, sweep, sendTokenFee, swapFee, tokenInfo: mint , setCheckpointMode, waiting, perps, perpsCost, perpsPrice, perpOpen, perpClose, perpPending}
}
