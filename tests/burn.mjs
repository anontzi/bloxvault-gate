// The stand-in for BBLX in tests: a 6 decimal mint at the address the executor was built with, and the vault's account.
import { lamports, getAddressEncoder } from '@solana/kit'
import { burnAccount, TOKEN_PROGRAM } from '../sdk/index.mjs'
import { BURN_TEST_MINT as mint } from './lean-id.mjs'

export const ONE = 1_000_000n, BURN = 69n * ONE

export async function giveBurnToken(svm, authority, amount = 10_000n * ONE) {
  const burn = await burnAccount(authority, mint)
  const put = (key, data) => svm.setAccount({ address: key, data, executable: false, lamports: lamports(3_000_000n), programAddress: TOKEN_PROGRAM, space: BigInt(data.length) })
  const m = new Uint8Array(82)
  new DataView(m.buffer).setBigUint64(36, 1_000_000_000n * ONE, true)
  m[44] = 6; m[45] = 1
  put(mint, m)
  const a = new Uint8Array(165), enc = getAddressEncoder()
  a.set(enc.encode(mint), 0); a.set(enc.encode(authority), 32)
  new DataView(a.buffer).setBigUint64(64, amount, true)
  a[108] = 1
  put(burn.account, a)
  return burn
}
