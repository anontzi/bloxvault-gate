// Opening a vault buys its BBLX. In tests a stand-in program sits at Jupiter's address and pays out from a pool.
import { lamports, getAddressEncoder, getProgramDerivedAddress, generateKeyPairSigner } from '@solana/kit'
import * as gate from '../sdk/index.mjs'
import { giveBurnToken, ONE } from './burn.mjs'
import { POOL_TEST_ID } from './lean-id.mjs'
import { burnAccount } from '../sdk/index.mjs'

const enc = getAddressEncoder()
const file = p => new URL(p, import.meta.url).pathname
export const BOUGHT = 28_000n * ONE
// A pool where 0.02 SOL buys 29,000 tokens: 80 SOL of real reserve plus 20 SOL virtual. The program then asks for 27,550.
const REAL = 80_000_000_000n, VIRTUAL = 20_000_000_000n
const RESERVE = 29_000n * ONE * (REAL + VIRTUAL + gate.BUY_LAMPORTS) / gate.BUY_LAMPORTS

/** Everything `openIx` needs: the two token accounts it uses, a pool, and the swap. */
export async function prepareOpen(svm, { executor, state, authority }, { out = BOUGHT, spend = gate.BUY_LAMPORTS } = {}) {
  svm.addProgramFromFile(gate.JUPITER, file('./jup-standin/target/deploy/jup_standin.so'))
  const burn = await giveBurnToken(svm, authority, 0n)
  const { buyer, wsol } = await gate.buyerOf(executor, state)
  const pool = (await getProgramDerivedAddress({ programAddress: gate.JUPITER, seeds: ['pool'] }))[0]
  const poolIn = (await generateKeyPairSigner()).address, poolOut = (await generateKeyPairSigner()).address
  const RENT = 2_039_280n
  const put = (key, mint, owner, amount, native) => {
    const d = new Uint8Array(165), v = new DataView(d.buffer)
    d.set(enc.encode(mint), 0); d.set(enc.encode(owner), 32); v.setBigUint64(64, amount, true); d[108] = 1
    if (native) { v.setUint32(109, 1, true); v.setBigUint64(113, RENT, true) }
    svm.setAccount({ address: key, data: d, executable: false, lamports: lamports(RENT), programAddress: gate.TOKEN_PROGRAM, space: 165n })
  }
  put(wsol, gate.WSOL, buyer, 0n, true)
  put(poolIn, gate.WSOL, pool, 0n, true)
  put(poolOut, burn.mint, pool, 1_000_000n * ONE)
  const passing = (await burnAccount(buyer, burn.mint, burn.tokenProgram)).account
  put(passing, burn.mint, buyer, 0n)
  const data = new Uint8Array(16), v = new DataView(data.buffer)
  v.setBigUint64(0, spend, true); v.setBigUint64(8, out, true)
  const a = (address, writable, signer) => ({ address, writable, signer })
  const swap = { data, accounts: [a(buyer, false, true), a(wsol, true), a(poolIn, true), a(poolOut, true), a(passing, true), a(pool), a(gate.TOKEN_PROGRAM)] }
  // The BBLX pool the program prices the buy from, laid out as a Pump AMM pool account.
  const pool_ = { address: POOL_TEST_ID, base: (await generateKeyPairSigner()).address, quote: (await generateKeyPairSigner()).address }
  const info = new Uint8Array(301), iv = new DataView(info.buffer)
  info.set(enc.encode(burn.mint), 43); info.set(enc.encode(gate.WSOL), 75)
  info.set(enc.encode(pool_.base), 139); info.set(enc.encode(pool_.quote), 171)
  iv.setBigUint64(245, VIRTUAL, true)
  svm.setAccount({ address: pool_.address, data: info, executable: false, lamports: lamports(RENT), programAddress: gate.TOKEN_PROGRAM, space: 301n })
  put(pool_.base, burn.mint, pool_.address, RESERVE)
  put(pool_.quote, gate.WSOL, pool_.address, REAL, true)
  return { burn, buyer, wsol, passing, pool: pool_, swap, minOut: out }
}
