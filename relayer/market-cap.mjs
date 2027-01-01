// Market cap in US dollars of the coins listed here, read from chain: Pump's curve, or the PumpSwap pool after
// graduation. The game's token buildings take their height from it.
import { readFileSync, writeFileSync } from 'node:fs'
import { coinAccounts } from '../sdk/launch.mjs'

const u64 = (data, at) => Number(new DataView(data.buffer, data.byteOffset).getBigUint64(at, true))
const SUPPLY = 1e9
const BBLX = 'FTm1bfhjFwbecFL5EeFXb5hU6Rj6jnV72szmAMWFpump'

/** `coins()` returns the listed mints, `usd(mint)` a dollar price. `file` keeps each coin's peak across restarts.
    Returns `mint => { mc, peak }`, with `.bblx()` for $BBLX. */
export function marketCaps({ chain, coins, usd, file, every = 60_000, log = () => {} }) {
  const caps = new Map(), peaks = new Map()
  try { for (const [mint, peak] of JSON.parse(readFileSync(file))) peaks.set(mint, peak) } catch {}
  let bblx
  async function priceInSol(mint) {
    const { curve, pool, AMM, base58 } = await coinAccounts(mint)
    const curveData = (await chain.account(curve))?.data
    if (!curveData) return
    if (!curveData[48]) return (u64(curveData, 16) / 1e9) / (u64(curveData, 8) / 1e6)   // SOL per coin on the curve
    const account = await chain.account(pool)
    if (account?.owner !== AMM) return
    const [base, quote] = await Promise.all([139, 171].map(at => chain.account(base58(account.data.subarray(at, at + 32)))))
    return (u64(quote.data, 64) / 1e9) / (u64(base.data, 64) / 1e6)
  }
  async function refresh() {
    const dollars = await usd('So11111111111111111111111111111111111111112')
    for (const mint of coins()) {
      const price = await priceInSol(mint).catch(() => undefined)
      if (!price) continue
      const mc = Math.round(price * SUPPLY * dollars)
      caps.set(mint, mc); peaks.set(mint, Math.max(mc, peaks.get(mint) || 0))
    }
    if (file) writeFileSync(file, JSON.stringify([...peaks]))
    const price = await usd(BBLX).catch(() => undefined)
    if (price) bblx = { mc: Math.round(price * SUPPLY) }
  }
  const run = () => refresh().catch(e => log(`market caps: ${e.message}`))
  run()
  const timer = setInterval(run, every); timer.unref?.()
  const get = mint => caps.has(mint) ? { mc: caps.get(mint), peak: peaks.get(mint) } : {}
  get.refresh = refresh
  get.bblx = () => bblx
  return get
}
