// Blueshift's Vector (https://github.com/blueshift-gg/vector) for one key type: ML-DSA-44. A vector account holds the
// public key; a transaction it "signs" carries a Verify (the ML-DSA verifier checks the signature) and an Advance
// (Vector checks that the signed digest covers every instruction, at the account's nonce). Written for @solana/kit;
// the byte formats are Vector's.
import { address, getProgramDerivedAddress, getAddressEncoder, AccountRole } from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'

export const VECTOR = address('vector6ET6FCE7SuVSX4sySruk7LmVKbgrHKfGZMeny')
export const MLDSA44 = address('MLDSA44TaUaTDm3hyxNPM5JTq4ZnjVLeRKicWeXuWzA')
export const SYSVAR_INSTRUCTIONS = address('Sysvar1nstructions1111111111111111111111111')
const SYSTEM = address('11111111111111111111111111111111')
/** Header, public key and prepared key. */
export const VECTOR_LEN = 112 + 1312 + 20544
export const SIGNATURE_LEN = 2420
/** Compute one Initialize transaction of an ML-DSA-44 account needs, and one Verify with its Advance. */
export const REGISTER_CU = 1_400_000

const enc = getAddressEncoder()
const concat = parts => { const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { o.set(p, i); i += p.length } return o }
const u16 = n => Uint8Array.of(n & 255, n >> 8)
const u64 = n => { const o = new Uint8Array(8); new DataView(o.buffer).setBigUint64(0, BigInt(n), true); return o }

/** The account of an ML-DSA-44 public key: the same for the same 24 words, on every cluster. */
export async function vectorAddress(publicKey) {
  const seed = sha256(concat([enc.encode(MLDSA44), publicKey]))
  return (await getProgramDerivedAddress({ programAddress: VECTOR, seeds: ['vector', seed] }))[0]
}

/** null until the account is finished. */
export const readVector = account => !account || account.owner !== VECTOR || account.data.length !== VECTOR_LEN || account.data.subarray(0, 32).every(b => !b)
  ? null : { nonce: account.data.slice(0, 32) }

/** The instructions (all fit one transaction) that create the account of `publicKey`. `payer` is a signer. */
export function registerIxs({ payer, vector, publicKey }) {
  const ix = data => ({
    programAddress: VECTOR,
    accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, { address: vector, role: AccountRole.WRITABLE },
      { address: SYSTEM, role: AccountRole.READONLY }, { address: MLDSA44, role: AccountRole.READONLY }],
    data,
  })
  // An account grows 10,240 bytes an instruction, so the prepared key takes three.
  return [ix(concat([[2], u16(0), publicKey])), ix(concat([[2], u16(0)])), ix(concat([[2], u16(0)]))]
}

const signerRole = r => r === AccountRole.READONLY_SIGNER || r === AccountRole.WRITABLE_SIGNER
const writableRole = r => r === AccountRole.WRITABLE || r === AccountRole.WRITABLE_SIGNER

/** SHA-256 of the instructions sysvar as the Advance sees it, without each Verify's digest address and signature. */
export function transactionHash(instructions, feePayer, verifyAt = 0) {
  const flags = new Map([[feePayer, 3]])
  for (const ix of instructions) for (const a of ix.accounts ?? []) flags.set(a.address, (flags.get(a.address) ?? 0) | (signerRole(a.role) ? 1 : 0) | (writableRole(a.role) ? 2 : 0))
  const parts = instructions.map((ix, i) => {
    const verify = i === verifyAt, data = ix.data ?? new Uint8Array(0)
    const accounts = (ix.accounts ?? []).flatMap((a, j) => verify && j === 1 ? [[[0], true], [enc.encode(a.address), false]] : [[[flags.get(a.address)], true], [enc.encode(a.address), true]])
    const cut = verify ? 0 : data.length
    return [[u16((ix.accounts ?? []).length), true], ...accounts, [enc.encode(ix.programAddress), true], [u16(data.length), true], [data.subarray(0, cut), true], [data.subarray(cut), false]]
  })
  let at = 2 + 2 * instructions.length
  const offsets = parts.map(p => { const start = at; at += p.reduce((n, [b]) => n + b.length, 0); return u16(start) })
  return sha256(concat([u16(instructions.length), ...offsets, ...parts.flat().filter(([, hashed]) => hashed).map(([b]) => b), u16(verifyAt + 1)]))
}

const toAddress = bytes => {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b)
  let s = ''; while (n) { s = A[Number(n % 58n)] + s; n /= 58n }
  for (const b of bytes) { if (b) break; s = '1' + s }
  return s
}

/** `instructions` signed by the ML-DSA key: a Verify and an Advance in front of them. The account must be the only
 * thing signed this way, and the transaction must be sent with exactly this fee payer and these instructions. */
export function signedByVector({ vector, nonce, secretKey, feePayer, validUntil, instructions }) {
  const verify = digest => ({
    programAddress: MLDSA44,
    accounts: [{ address: vector, role: AccountRole.READONLY }, { address: digest, role: AccountRole.READONLY }],
    data: new Uint8Array(SIGNATURE_LEN),
  })
  const advance = {
    programAddress: VECTOR,
    accounts: [{ address: vector, role: AccountRole.WRITABLE }, { address: SYSVAR_INSTRUCTIONS, role: AccountRole.READONLY }],
    data: concat([[0], u64(validUntil)]),
  }
  // The digest's address stands where it is not hashed, so any placeholder gives the same hash.
  const hash = transactionHash([verify(SYSTEM), advance, ...instructions], feePayer)
  const digest = sha256(concat([hash, nonce]))
  const signed = verify(toAddress(digest))
  signed.data = ml_dsa44.sign(concat([new TextEncoder().encode('vector:'), digest]), secretKey)
  return [signed, advance, ...instructions]
}

/** Close the account and return its rent to `to`. Goes inside `signedByVector`. */
export function closeVectorIx({ vector, to }) {
  return {
    programAddress: VECTOR,
    accounts: [
      { address: SYSVAR_INSTRUCTIONS, role: AccountRole.READONLY }, { address: vector, role: AccountRole.READONLY },
      { address: VECTOR, role: AccountRole.READONLY }, { address: vector, role: AccountRole.WRITABLE }, { address: to, role: AccountRole.WRITABLE },
    ],
    // Passthrough: one signer (the account itself), one instruction of 2 accounts with account 0 signing, data [4] (Close).
    data: Uint8Array.of(1, 1, 0, 1, 2, 1, 0, 1, 0, 4),
  }
}
