// The vault a page or a script drives: keys from the 24 words, opening, sending, swapping and closing.
// Everything on chain goes through `chain` (an RPC), orders through `relay` (POST /tx), swap routes through `quote`.
import {
  address, pipe, createKeyPairSignerFromPrivateKeyBytes, createTransactionMessage, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageConfig, appendTransactionMessageInstructions,
  signTransactionMessageWithSigners, getBase64EncodedWireTransaction, getProgramDerivedAddress, getAddressEncoder, AccountRole,
} from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import * as gate from './index.mjs'
import { relayedTransaction, relayerSigner, createAtaIx } from './client.mjs'

export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
export const ORDER_FEE = 1_000_000n          // paid to the relayer from the vault, plus the rent of any account it creates
export const SLIPPAGE_BPS = 100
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

/** config = { network, lean, executor, guard, scratch, burnMint, pool, relayer }. */
export function createVaultEngine({ config, chain, relay, quote, wait = () => Promise.resolve() }) {
  const { lean, executor, guard, scratch, burnMint } = config
  const network = gate.NETWORK[config.network]
  const relayer = relayerSigner(config.relayer)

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
      const at = { index, stateKey, state, authority, done }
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
  async function own(keys, instructions, { cu = 1_400_000 } = {}) {
    const blockhash = await chain.blockhash()
    const signed = await signTransactionMessageWithSigners(pipe(
      createTransactionMessage({ version: 1 }),
      m => setTransactionMessageFeePayerSigner(keys.vaultKey, m),
      m => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      m => setTransactionMessageConfig({ computeUnitLimit: cu, loadedAccountsDataSizeLimit: 40 * 1024 * 1024 }, m),
      m => appendTransactionMessageInstructions(instructions, m)))
    await chain.send(getBase64EncodedWireTransaction(signed))
  }

  /** SOL the vault key needs before a new vault can be opened. */
  async function openCost() {
    const rent = await chain.rent(gate.STATE_LEN) + await chain.rent(8) + await chain.rent(300)
    return rent + gate.BUY_LAMPORTS + 15_000_000n   // accounts made and closed again while opening, and fees
  }

  /** Make (or finish making) the vault: state account, ML-DSA key, and the BBLX bought with 0.02 SOL. */
  async function open(keys, progress = () => {}) {
    let vault = await find(keys)
    if (vault.status === 'open') return vault
    const { state, stateKey, authority, done } = vault
    const payer = keys.vaultKey
    if (vault.status === 'new') {
      const need = await openCost(), have = await lamportsOf(payer.address)
      if (have < need) throw Object.assign(new Error('not enough SOL to open the vault'), { need, have, address: payer.address })
      progress('create', 0)
      const rent = await chain.rent(gate.STATE_LEN)
      const create = new Uint8Array(52), v = new DataView(create.buffer)
      v.setBigUint64(4, rent, true); v.setBigUint64(12, BigInt(gate.STATE_LEN), true); create.set(enc.encode(lean), 20)
      await own(keys, [
        { programAddress: gate.SYSTEM_PROGRAM, data: create, accounts: [payer, stateKey].map(s => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })) },
        gate.initIx({ lean, state: stateKey, vaultKey: payer, network, mldsaPublicKey: keys.mldsa.publicKey })])
      vault = await find(keys)
    }
    for (let step = vault.step; step < gate.PREPARE_STEPS; step++) {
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
    await own(keys, [gate.openIx({
      executor, payer, state, done, buyer, wsol, passing, burn: { ...burn, account: vaultAccount }, pool: config.pool,
      swap: { data: b64(q.swapInstruction.data), accounts: q.swapInstruction.accounts.map(a => ({ address: address(a.pubkey), signer: a.isSigner, writable: a.isWritable })) },
    })])
    return find(keys)
  }

  // ---- orders: approved with ML-DSA, signed by the vault key, carried out and paid through the relayer ----
  async function newAccounts(create) {
    let rent = 0n
    const missing = []
    for (const c of create) {
      const a = await ataOf(c.owner, c.mint, c.tokenProgram)
      if (await chain.account(a)) continue
      rent += await chain.rent(c.tokenProgram === TOKEN_2022_PROGRAM ? 300 : 165)
      missing.push({ ...c, account: a })
    }
    return { fee: ORDER_FEE + rent, missing }
  }

  async function order(keys, action, { create = [] } = {}) {
    const vault = await find(keys)
    if (vault.status !== 'open') throw new Error('open the vault first')
    const { state, authority, done } = vault
    const burn = await burnToken()
    const account = await ataOf(authority, burn.mint, burn.tokenProgram)
    if ((await tokens(account) ?? 0n) < BURN * 10n ** BigInt(burn.decimals)) throw new Error('the vault needs 69 BBLX for this order: send BBLX to it first')
    const { fee, missing } = await newAccounts(create)
    const made = missing.map(c => createAtaIx({ payer: relayer, ...c }))
    const expiry = await chain.slot() + VALID_SLOTS
    const digest = gate.orderHash({ network, lean, state, nonce: vault.nonce, expiry, fee, action })
    const approve = gate.approveIx({ lean, scratch, state, vaultKey: keys.vaultKey, expiry, fee, action, signature: gate.signOrder(digest, keys.mldsa.secretKey) })
    const execute = gate.executeIx({ executor, relayer, state, done, authority, action, burn: { ...burn, account } })
    const wrap = async instructions => relayedTransaction({ relayer, blockhash: await chain.blockhash(), instructions, computeUnits: 1_400_000, large: true })
    let both
    try { both = await wrap([approve, ...made, execute]) } catch (e) { if (!/size|large|exceed/i.test(e.message)) throw e }
    if (both && atob(both).length <= MAX_TX) return { ...await relay(both), fee }
    // Too large for one transaction: the vault key pays for the approval, the relayer carries it out.
    await own(keys, [approve])
    await wait()
    return { ...await relay(await wrap([...made, execute])), fee }
  }

  const authoritySigner = (authority, writable) => ({ address: authority, signer: true, writable })

  async function sendSol(keys, to, amount) {
    const { authority } = await find(keys)
    const data = new Uint8Array(12), v = new DataView(data.buffer)
    v.setUint32(0, 2, true); v.setBigUint64(4, amount, true)
    return order(keys, { program: gate.SYSTEM_PROGRAM, data, accounts: [authoritySigner(authority, true), { address: address(to), writable: true }] })
  }

  async function sendToken(keys, tokenMint, to, amount) {
    const { authority } = await find(keys)
    const m = await mint(tokenMint)
    const from = await ataOf(authority, m.mint, m.tokenProgram), dest = await ataOf(address(to), m.mint, m.tokenProgram)
    const data = new Uint8Array(10), v = new DataView(data.buffer)
    data[0] = 12; v.setBigUint64(1, amount, true); data[9] = m.decimals   // TransferChecked
    return order(keys, { program: m.tokenProgram, data, accounts: [{ address: from, writable: true }, { address: m.mint }, { address: dest, writable: true }, authoritySigner(authority, false)] },
      { create: [{ owner: address(to), mint: m.mint, tokenProgram: m.tokenProgram }] })
  }

  /** A price for swapping `amount` of `from` into `to` inside the vault. `gate.WSOL` stands for SOL. */
  async function price(keys, from, to, amount) {
    const { authority } = await find(keys)
    let j
    for (const maxAccounts of ['30', '20']) {
      j = await quote({ inputMint: from, outputMint: to, amount: String(amount), taker: authority, slippageBps: String(SLIPPAGE_BPS), maxAccounts, wrapAndUnwrapSol: 'false', transactionVersion: '1' })
      if (j.swapInstruction.accounts.length <= 48) break
    }
    return { from, to, amount, out: BigInt(j.outAmount), min: BigInt(j.otherAmountThreshold), route: (j.routePlan || []).map(r => r.swapInfo.label), build: j, at: Date.now() }
  }

  async function swapAccounts(authority, from, to) {
    const list = [...(from === gate.WSOL || to === gate.WSOL ? [gate.WSOL] : []), ...[from, to].filter(m => m !== gate.WSOL)]
    return Promise.all(list.map(async m => ({ owner: authority, mint: address(m), tokenProgram: (await mint(m)).tokenProgram })))
  }

  /** What an order will sign as its fee. Send SOL: ORDER_FEE. */
  async function sendTokenFee(tokenMint, to) {
    const m = await mint(tokenMint)
    return (await newAccounts([{ owner: address(to), mint: m.mint, tokenProgram: m.tokenProgram }])).fee
  }
  /** `back` is the rent of the passing wrapped SOL account: it returns to the vault in the same order. */
  async function swapFee(keys, from, to) {
    const { authority } = await find(keys)
    const { fee, missing } = await newAccounts(await swapAccounts(authority, from, to))
    return { fee, back: missing.some(c => c.mint === gate.WSOL) ? await chain.rent(165) : 0n }
  }

  /** Swap at a price from `price`. The order refuses to leave the vault with less than the shown minimum. */
  async function swap(keys, q) {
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
    return order(keys, action, { create })
  }

  /** Close an emptied vault: its rent goes back to the vault key. */
  async function close(keys) {
    const vault = await find(keys)
    if (vault.status === 'new') throw new Error('there is no vault to close')
    const held = await holdings(vault)
    if (held.tokens.length || held.sol > 0n || held.bblx >= held.burnPerOrder) throw new Error('move everything out of the vault first')
    const expiry = await chain.slot() + VALID_SLOTS
    const digest = gate.closeHash({ network, lean, state: vault.state, nonce: vault.nonce, expiry })
    await own(keys, [gate.closeIx({ lean, state: vault.state, scratch, vaultKey: keys.vaultKey, expiry, signature: gate.signOrder(digest, keys.mldsa.secretKey) })])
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

  return { find, holdings, openCost, open, order, sendSol, sendToken, price, swap, close, setupBalance, sweep, sendTokenFee, swapFee, tokenInfo: mint }
}
