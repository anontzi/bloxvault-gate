// BloxVault Gate: build the approval (Lean program) and the execution (executor program).
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { shake256 } from '@noble/hashes/sha3.js'
import { getAddressEncoder, getProgramDerivedAddress, AccountRole, address } from '@solana/kit'

export const STATE_LEN = 36560
export const PREPARE_STEPS = 22
export const NETWORK = { devnet: 1n, mainnet: 2n }
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111')

const enc = getAddressEncoder()
const concat = parts => Uint8Array.from(parts.flatMap(p => [...p]))
const u64 = v => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return b }
const ro = a => ({ address: a, role: AccountRole.READONLY })
const rw = a => ({ address: a, role: AccountRole.WRITABLE })
const signs = (s, writable) => ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s })

export const newKey = seed => ml_dsa44.keygen(seed)

export async function addresses(executor, state) {
  const derive = async seed => (await getProgramDerivedAddress({ programAddress: executor, seeds: [seed, enc.encode(state)] }))[0]
  return { authority: await derive('gate'), done: await derive('done') }
}

// ---- Lean program: set up a vault ----
export const initIx = ({ lean, state, vaultKey, network, mldsaPublicKey }) =>
  ({ programAddress: lean, data: concat([u64(network), mldsaPublicKey]), accounts: [signs(state, true), signs(vaultKey, false)] })
export const prepareIx = ({ lean, state }) => ({ programAddress: lean, data: new Uint8Array(0), accounts: [rw(state)] })

// ---- approve ----
const flagsOf = a => (a.signer ? 1 : 0) | (a.writable ? 2 : 0)

/** `action` = { program, accounts: [{ address, signer, writable, keypair? }], data } */
export const actionHash = action => sha256(concat([
  enc.encode(action.program),
  [action.accounts.length],
  ...action.accounts.flatMap(a => [enc.encode(a.address), [flagsOf(a)]]),
  action.data,
]))

/** The 32 bytes ML-DSA signs. */
export const orderHash = ({ network, lean, state, nonce, expiry, fee = 0n, action }) => shake256(concat([
  new TextEncoder().encode('bxgate01'), u64(network), enc.encode(lean), enc.encode(state), u64(nonce), u64(expiry), u64(fee), actionHash(action),
]), { dkLen: 32 })

export const signOrder = (order, mldsaSecretKey) => ml_dsa44.sign(order, mldsaSecretKey)

export const approveIx = ({ lean, state, vaultKey, expiry, fee = 0n, action, signature }) =>
  ({ programAddress: lean, data: concat([u64(expiry), u64(fee), actionHash(action), signature]), accounts: [rw(state), signs(vaultKey, false)] })

export const nextNonce = stateData => new DataView(stateData.buffer, stateData.byteOffset).getBigUint64(48, true)

// ---- executor program ----
export const openIx = ({ executor, payer, state, done }) =>
  ({ programAddress: executor, data: Uint8Array.of(0), accounts: [signs(payer, true), ro(state), rw(done), ro(SYSTEM_PROGRAM)] })

export function executeIx({ executor, relayer, state, done, authority, action }) {
  const inner = action.accounts.map(a => {
    // The authority signs inside the program, never in the transaction.
    if (a.signer && a.address !== authority) return signs(a.keypair, a.writable)
    return a.writable ? rw(a.address) : ro(a.address)
  })
  return {
    programAddress: executor,
    accounts: [signs(relayer, true), ro(state), rw(done), rw(authority), ro(SYSTEM_PROGRAM), ro(action.program), ...inner],
    data: concat([[1, action.accounts.length], action.accounts.map(flagsOf), action.data]),
  }
}
