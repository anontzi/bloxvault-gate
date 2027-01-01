// BloxVault Gate: build the approval (Lean program) and the execution (executor program).
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { shake256 } from '@noble/hashes/sha3.js'
import { getAddressEncoder, getProgramDerivedAddress, AccountRole, address } from '@solana/kit'

export const STATE_LEN = 20664
/** The scratch account: any account of this size owned by the Lean program. One serves every vault. */
export const SCRATCH_LEN = 14584
export const PREPARE_STEPS = 21
export const NETWORK = { devnet: 1n, mainnet: 2n }
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111')
export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
export const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
export const WSOL = address('So11111111111111111111111111111111111111112')

const enc = getAddressEncoder()
const concat = parts => Uint8Array.from(parts.flatMap(p => [...p]))
const u64 = v => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return b }
const ro = a => ({ address: a, role: AccountRole.READONLY })
const rw = a => ({ address: a, role: AccountRole.WRITABLE })
const signs = (s, writable) => ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s })

export const newKey = seed => ml_dsa44.keygen(seed)

export async function addresses(executor, state) {
  const derive = async seed => (await getProgramDerivedAddress({ programAddress: executor, seeds: [seed, enc.encode(state)] }))[0]
  return { authority: await derive('gate'), done: await derive('done'), pq: await derive('pq') }
}

// ---- Lean program: set up a vault ----
export const initIx = ({ lean, state, vaultKey, network, mldsaPublicKey }) =>
  ({ programAddress: lean, data: concat([u64(network), mldsaPublicKey]), accounts: [signs(state, true), signs(vaultKey, false)] })
export const prepareIx = ({ lean, state, scratch }) => ({ programAddress: lean, data: new Uint8Array(0), accounts: [rw(state), rw(scratch)] })

// ---- approve ----
const flagsOf = a => (a.signer ? 1 : 0) | (a.writable ? 2 : 0)

/** The authority's wrapped SOL account, used by `wrap` and `unwrap`. */
export const wsolAccount = async authority =>
  (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [enc.encode(authority), enc.encode(TOKEN_PROGRAM), enc.encode(WSOL)] }))[0]

/** Wrap, unwrap and the floors, as the program reads them. */
function guardsOf(a) {
  const floors = a.floors ?? []
  return concat([u64(a.wrap ?? 0n), [a.unwrap ? 1 : 0], [floors.length], ...floors.map(f => {
    const at = a.accounts.findIndex(x => x.address === f.account)
    if (at < 0) throw new Error('a floor must be on one of the instruction accounts')
    return [at, ...u64(f.atLeast)]
  })])
}

/** Every order burns 69 BBLX. `burn` = { mint, tokenProgram, account }, account being the authority's own. */
export const burnAccount = async (authority, mint, tokenProgram = TOKEN_PROGRAM) =>
  ({ mint, tokenProgram, account: (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [enc.encode(authority), enc.encode(tokenProgram), enc.encode(mint)] }))[0] })

/** `action` = { program, accounts: [{ address, signer, writable, keypair? }], data, wrap?, unwrap?, wsol?, floors?, guard? }.
 * `wrap` lamports of native SOL are wrapped before the instruction; `unwrap` turns wrapped SOL back after it.
 * Either one needs `wsol`, the authority's wrapped SOL account.
 * `floors` = [{ account, atLeast }]: after the instruction that token account of the authority (or the authority's
 * own SOL, when `account` is the authority) still holds at least `atLeast`. At most 4. They need `guard`, the Lean
 * guard program the executor was built with. */
export const actionHash = action => sha256(concat([
  enc.encode(action.program),
  guardsOf(action),
  [action.accounts.length],
  ...action.accounts.flatMap(a => [enc.encode(a.address), [flagsOf(a)]]),
  action.data,
]))

/** The 32 bytes ML-DSA signs. */
export const orderHash = ({ network, lean, state, nonce, expiry, fee = 0n, action }) => shake256(concat([
  new TextEncoder().encode('bxgate01'), u64(network), enc.encode(lean), enc.encode(state), u64(nonce), u64(expiry), u64(fee), actionHash(action),
]), { dkLen: 32 })

export const signOrder = (order, mldsaSecretKey) => ml_dsa44.sign(order, mldsaSecretKey)

export const approveIx = ({ lean, state, scratch, vaultKey, expiry, fee = 0n, action, signature }) =>
  ({ programAddress: lean, data: concat([u64(expiry), u64(fee), actionHash(action), signature]), accounts: [rw(state), signs(vaultKey, false), rw(scratch)] })

// ---- vaults approved through Blueshift's Vector (see vector.mjs) ----
/** The size of a linked vault's `done` account, which then holds its approval too. */
export const LINKED_LEN = 128

/** A linked vault's record from its `done` account, or null if the vault is not linked. */
export function readLinked(executor, account) {
  if (!account || account.owner !== executor || account.data.length !== LINKED_LEN) return null
  const d = account.data, v = new DataView(d.buffer, d.byteOffset)
  return { done: v.getBigUint64(0, true), closed: d.subarray(8, 40).every(b => !b), number: v.getBigUint64(72, true), expiry: v.getBigUint64(80, true), fee: v.getBigUint64(88, true) }
}

const linkedAccounts = (done, vaultKey, vector) => [signs(vaultKey, false), rw(done), ro(vector), ro('Sysvar1nstructions1111111111111111111111111')]
/** The approval of a linked vault. It counts only in a transaction the vault's Vector account signs. */
export const approveLinkedIx = ({ executor, state, done, vaultKey, vector, expiry, fee = 0n, action }) =>
  ({ programAddress: executor, accounts: linkedAccounts(done, vaultKey, vector), data: concat([[3], enc.encode(state), u64(expiry), u64(fee), actionHash(action)]) })
export const closeLinkedIx = ({ executor, state, done, vaultKey, vector }) =>
  ({ programAddress: executor, accounts: linkedAccounts(done, vaultKey, vector), data: concat([[5], enc.encode(state)]) })

/** The order that moves a vault with a Lean state account to Vector approvals. */
export const linkAction = (executor, vector) => ({ program: executor, accounts: [{ address: vector }], data: new Uint8Array([2]) })

/** Open a new vault that is linked from the start: `openIx`, signed by the state key too, with the vector account. */
export const openLinkedIx = ({ vector, stateKey, ...open }) => {
  const ix = openIx({ ...open, state: stateKey.address })
  const data = ix.data.slice(); data[0] = 4
  return { programAddress: ix.programAddress, data, accounts: [ix.accounts[0], signs(stateKey, false), ...ix.accounts.slice(2, 15), ro(vector), ...ix.accounts.slice(15)] }
}

/** What ML-DSA signs to close the vault and send the state account's rent back to the vault key. */
export const closeHash = ({ network, lean, state, nonce, expiry }) => shake256(concat([
  new TextEncoder().encode('bxclose1'), u64(network), enc.encode(lean), enc.encode(state), u64(nonce), u64(expiry),
]), { dkLen: 32 })

/** Move every asset out of the vault first: closing does not look at what the authority address holds. */
export const closeIx = ({ lean, state, scratch, vaultKey, expiry, signature }) =>
  ({ programAddress: lean, data: concat([u64(expiry), signature]), accounts: [rw(state), signs(vaultKey, true), rw(scratch)] })

export const nextNonce = stateData => new DataView(stateData.buffer, stateData.byteOffset).getBigUint64(48, true)

// ---- executor program ----
export const JUPITER = address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
export const BUY_LAMPORTS = 20_000_000n

/** The address that signs the opening buy, and its wrapped SOL account. It holds nothing but the SOL being spent. */
export async function buyerOf(executor, state) {
  const buyer = (await getProgramDerivedAddress({ programAddress: executor, seeds: ['buy', enc.encode(state)] }))[0]
  return { buyer, wsol: await wsolAccount(buyer) }
}

/** What the program requires of the opening buy, from the pool account's bytes and its two reserve balances. */
export function poolMinimum(poolData, base, quote) {
  const v = new DataView(poolData.buffer, poolData.byteOffset)
  const virtual = v.getBigUint64(245, true) | (v.getBigInt64(253, true) << 64n)
  return base * BUY_LAMPORTS / (quote + virtual + BUY_LAMPORTS) * 95n / 100n
}

/** Buy the vault its BBLX and open it. `swap` = { accounts: [{ address, signer, writable }], data }: a Jupiter swap of
 * 0.02 SOL from the buyer's wrapped SOL account into `passing` (the buyer's own BBLX account), with the buyer as its authority.
 * The three token accounts must exist. `pool` = { address, base, quote }, the BBLX pool and its two reserve accounts.
 * The program requires 95% of the pool price (see `poolMinimum`); `minOut` can only ask for more.
 * The Pump AMM charges the buyer rent for its volume account: send the buyer some SOL first (0.01 is plenty); what is left comes back. */
export const openIx = ({ executor, payer, state, done, buyer, wsol, passing, burn, pool, minOut = 0n, swap }) => ({
  programAddress: executor,
  accounts: [signs(payer, true), ro(state), rw(done), ro(SYSTEM_PROGRAM), rw(buyer), rw(wsol), ro(TOKEN_PROGRAM), rw(burn.account), ro(burn.mint), ro(JUPITER), rw(passing), ro(burn.tokenProgram), ro(pool.address), ro(pool.base), ro(pool.quote),
    ...swap.accounts.map(a => a.writable ? rw(a.address) : ro(a.address))],
  data: concat([[0], u64(minOut), [swap.accounts.length], swap.accounts.map(flagsOf), swap.data]),
})

/** Blueshift's Afterglow account that names its latest finalized post-quantum checkpoint. */
export const AFTERGLOW_LATEST = address('4CMuo1Av846ucgabiWVtL7Kyub6SGjhfXNz1RoZyfXMk')

/** The order that turns a vault's checkpoint mode on or off. While it is on, turning it off waits like any order. */
export const checkpointModeAction = (executor, on) => ({ program: executor, accounts: [], data: new Uint8Array([on ? 1 : 0]) })

/** The most an order that skips the checkpoint wait can pay the relayer (the program's `INSTANT_FEE`). */
export const INSTANT_FEE = 20_000_000n
export const PQ_LEN = 64
export const FALLBACK_SECONDS = 24 * 60 * 60

/** The checkpoint mode account: whether the mode is on, and which approval was queued when. Null reads as off. */
export function readMode(executor, account) {
  if (!account || account.owner !== executor || account.data.length !== PQ_LEN) return { on: false, number: 0n, slot: 0n, time: 0n }
  const v = new DataView(account.data.buffer, account.data.byteOffset)
  return { on: account.data[0] === 1, number: v.getBigUint64(8, true), slot: v.getBigUint64(16, true), time: v.getBigInt64(24, true) }
}

/** The slot of Afterglow's newest finalized checkpoint, from its Latest account; 0 when there is none. */
export function checkpointSlot(account) {
  const disc = [0xee, 0x54, 0x39, 0x5b, 0xde, 0x0a, 0xe5, 0xa7]
  if (!account || account.owner !== 'Afterg1owgMvi2UpoXsuQUsFYPEXR7MXJQfv3T5B1xGQ' || account.data.length < 16 || disc.some((b, i) => account.data[i] !== b)) return 0n
  return new DataView(account.data.buffer, account.data.byteOffset).getBigUint64(8, true)
}

/** Note on chain when the approved order was first seen. Anyone can send it; needed only while checkpoint mode is on. */
export const queueIx = ({ executor, state, done, pq }) =>
  ({ programAddress: executor, accounts: [ro(state), ro(done), rw(pq)], data: new Uint8Array([2]) })

export function executeIx({ executor, relayer, state, done, authority, pq, burn, action }) {
  const inner = action.accounts.map(a => {
    // The authority signs inside the program, never in the transaction.
    if (a.signer && a.address !== authority) return signs(a.keypair, a.writable)
    return a.writable ? rw(a.address) : ro(a.address)
  })
  const sol = (action.wrap ?? 0n) > 0n || action.unwrap ? [rw(action.wsol), ro(TOKEN_PROGRAM)] : []
  return {
    programAddress: executor,
    accounts: [signs(relayer, true), ro(state), rw(done), rw(authority), ro(SYSTEM_PROGRAM), ro(action.program), rw(burn.account), rw(burn.mint), ro(burn.tokenProgram), rw(pq), ro(AFTERGLOW_LATEST), ...sol, ...inner, ...(action.floors?.length ? [ro(action.guard)] : [])],
    data: concat([[1], guardsOf(action), [action.accounts.length], action.accounts.map(flagsOf), action.data]),
  }
}
