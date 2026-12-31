// The open relay yard of BloxVault Gate: approved orders posted as memos on Solana Edgenet, where anyone can
// pick one up, carry it out on its own network and earn the fee signed in it. There is no server of ours in it.
// A post holds none of your keys and no signature: the approval is already on chain, and the executor program runs
// only an instruction that matches it. Changing a post only makes it fail. A bridge order also carries the key of a
// new, empty account that Circle's program fills; it controls nothing.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { address, createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit'
import * as gate from './index.mjs'
import { createAtaIx } from './client.mjs'

export const EDGENET = 'https://edgenet.solana.com'
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
/** Every post lists this read-only account, so one query finds every order. */
export const YARD = sha256(new TextEncoder().encode('bloxvault gate yard v1'))
const PREFIX = /^(?:\[\d+\]\s*)?bloxvault3 (devnet|mainnet) \| /

// ---- What a post says ---------------------------------------------------------------------------------------
const toB64 = u => { let s = ''; for (const b of u) s += String.fromCharCode(b); return btoa(s) }
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const flags = a => (a.signer ? 1 : 0) | (a.writable ? 2 : 0)

/** `post` = { network: 'mainnet' | 'devnet', state, nonce, expiry, fee, action, create, extra }. `extra` is the seed of a one-off signer. */
export function encodePost({ network, state, nonce, expiry, fee, action, create = [], extra }) {
  return `bloxvault3 ${network} | ` + JSON.stringify({
    s: state, n: String(nonce), e: String(expiry), f: String(fee),
    p: action.program, d: toB64(action.data), a: action.accounts.map(a => [a.address, flags(a)]),
    ...(action.wsol && { w: [String(action.wrap ?? 0n), action.unwrap ? 1 : 0, action.wsol] }),
    ...(action.floors?.length && { l: action.floors.map(f => [f.account, String(f.atLeast)]) }),
    c: create.map(c => [c.owner, c.mint, c.tokenProgram]),
    ...(extra && { x: toB64(extra) }),
  })
}

/** The order in a memo, or null if the memo is not one. Nothing in it is trusted: the chain checks it. */
export function decodePost(text) {
  const t = String(text || ''), m = t.match(PREFIX)
  if (!m) return null
  try {
    const j = JSON.parse(t.slice(m[0].length))
    if (j.a.length > 48 || j.c.length > 4) return null
    const action = {
      program: address(j.p), data: fromB64(j.d),
      accounts: j.a.map(([a, f]) => ({ address: address(a), signer: !!(f & 1), writable: !!(f & 2) })),
      ...(j.w && { wrap: BigInt(j.w[0]), unwrap: !!j.w[1], wsol: address(j.w[2]) }),
      ...(j.l && { floors: j.l.map(([account, atLeast]) => ({ account: address(account), atLeast: BigInt(atLeast) })) }),
    }
    return {
      network: m[1], state: address(j.s), nonce: BigInt(j.n), expiry: BigInt(j.e), fee: BigInt(j.f), action,
      create: j.c.map(([owner, mint, tokenProgram]) => ({ owner: address(owner), mint: address(mint), tokenProgram: address(tokenProgram) })),
      ...(j.x && { extra: fromB64(j.x) }),
    }
  } catch { return null }
}

/** The instructions that carry a posted order out, paid by `payer` (a signer). `burn` = { mint, tokenProgram }. */
export async function executionOf({ post, payer, executor, guard, burn, chain }) {
  const { authority, done, pq } = await gate.addresses(executor, post.state)
  // The vault signs inside the program. The only other signature a post may ask for is from the one-off key it
  // carries itself, never from the payer.
  const extra = post.extra && await createKeyPairSignerFromPrivateKeyBytes(post.extra)
  if (extra?.address === payer.address || post.action.accounts.some(a => a.signer && a.address !== authority && a.address !== extra?.address)) throw new Error('this post asks for another signature')
  const accounts = post.action.accounts.map(a => a.signer && a.address === extra?.address ? { ...a, keypair: extra } : a)
  const { account } = await gate.burnAccount(authority, burn.mint, burn.tokenProgram)
  const made = []
  for (const c of post.create) {
    const a = (await gate.burnAccount(c.owner, c.mint, c.tokenProgram)).account
    if (!await chain.account(a)) made.push(createAtaIx({ payer, ...c, account: a }))
  }
  return [...made, gate.executeIx({ executor, relayer: payer, state: post.state, done, authority, pq, action: { ...post.action, accounts, guard }, burn: { ...burn, account } })]
}

// ---- Edgenet ------------------------------------------------------------------------------------------------
const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function b58(buf) {
  let n = 0n; for (const b of buf) n = n * 256n + BigInt(b)
  let s = ''; while (n) { s = A[Number(n % 58n)] + s; n /= 58n }
  for (const b of buf) { if (b) break; s = '1' + s }
  return s
}
function unb58(s) {
  let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c))
  const out = new Uint8Array(32); for (let i = 31; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n }
  return out
}
const cat = (...parts) => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let i = 0; for (const p of parts) { o.set(p, i); i += p.length } return o }
const u32 = n => new Uint8Array(new Uint32Array([n]).buffer)
const u16 = n => new Uint8Array(new Uint16Array([n]).buffer)
const onCurve = a => { try { ed25519.Point.fromBytes(a); return true } catch { return false } }

/** The player's Edgenet address for the same 24 words (the same one the Brainblox game uses). */
function edgenetKey(seed) {
  const keys = ml_dsa44.keygen(seed), kh = sha256(keys.publicKey), te = new TextEncoder()
  for (let bump = 255; bump >= 0; bump--) {
    const addr = sha256(cat(te.encode('typed-signer'), new Uint8Array([1]), kh, new Uint8Array([bump]), new Uint8Array(32), te.encode('ProgramDerivedAddress')))
    if (!onCurve(addr)) return { keys, addr, bump, address: b58(addr) }
  }
}

/** The yard on Edgenet. `post` sends one memo (getting test gas from the faucet first); `read` lists the newest. */
export function edgenetYard({ url = EDGENET, fetch: f = (...a) => fetch(...a), pause = 2000 } = {}) {
  const rpc = async (method, params) => {
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    if (!r.ok) throw new Error('Edgenet answered HTTP ' + r.status)
    const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result
  }
  async function memoFromTx(sig) {
    const r = await rpc('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 2 }]).catch(() => null)
    if (!r?.transaction?.[0]) return null
    const tx = fromB64(r.transaction[0])
    if (tx[0] !== 130 || tx.length < 200) return null
    return new TextDecoder().decode(tx.subarray(200, 200 + (tx[184] | (tx[185] << 8))))
  }
  return {
    async post(seed, text) {
      const key = edgenetKey(seed)
      if ((await rpc('getBalance', [key.address])).value < 100_000) {
        await rpc('requestAirdrop', [key.address, 1e9])
        for (let i = 0; i < 15 && (await rpc('getBalance', [key.address])).value < 100_000; i++) await new Promise(r => setTimeout(r, pause))
      }
      const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
      // A native ML-DSA (SIMD-0759) v2 transaction: 0 lamports to itself, plus the memo and the yard account.
      const memo = new TextEncoder().encode(text), transfer = cat(u32(2), new Uint8Array(8))
      const msg = cat(new Uint8Array([130, 1, 0, 3]), u32(0b1100), unb58(value.blockhash), new Uint8Array([2, 4]), key.addr, new Uint8Array(32), unb58(MEMO_PROGRAM), YARD,
        u32(1400000), u32(1048576), new Uint8Array([1, 2]), u16(transfer.length), new Uint8Array([2, 0]), u16(memo.length), new Uint8Array([0, 0]), transfer, memo)
      const tx = cat(msg, new Uint8Array([1, key.bump]), key.keys.publicKey, ml_dsa44.sign(msg, key.keys.secretKey, { context: key.addr }))
      if (tx.length > 8192) throw new Error('this order is too large for the yard: run it yourself')
      return rpc('sendTransaction', [toB64(tx), { encoding: 'base64', skipPreflight: true }])
    },
    /** The newest posts that pass `is(text)`: Solana vault orders unless another kind is asked for. */
    async read(limit = 100, { is = decodePost, tag = 'bloxvault3' } = {}) {
      const sigs = (await rpc('getSignaturesForAddress', [b58(YARD), { limit }])).filter(s => !s.err)
      const out = []
      for (const s of sigs) {
        let text = s.memo && String(s.memo).replace(/^\[\d+\]\s*/, '')
        if (!text || !is(text) && text.includes(tag)) text = await memoFromTx(s.signature)
        if (text && is(text)) out.push({ tx: s.signature, time: s.blockTime || 0, text })
      }
      return out
    },
  }
}
