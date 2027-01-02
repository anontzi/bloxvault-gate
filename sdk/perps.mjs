// Jupiter Perps (SOL, ETH and BTC markets) as orders a vault can sign. A request is filled or refused by Jupiter's keeper in a later
// transaction; this module only builds the request and reads the position. Browser and Node.
import { address, getProgramDerivedAddress, getAddressEncoder } from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import { ATA_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, WSOL } from './index.mjs'

export const PERPS_PROGRAM = address('PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu')
const POOL = address('5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq')
const CUSTODY = { sol: address('7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz'), eth: address('AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn'),
  btc: address('5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm'), usdc: address('G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa') }
/** The token each market trades (wrapped SOL, Wormhole ETH, Wormhole BTC), used to ask its price. `sample` is about $10 to $100 of it. */
export const MARKETS = {
  sol: { decimals: 9, mint: WSOL, sample: 100_000_000n },
  eth: { decimals: 8, mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', sample: 1_000_000n },
  btc: { decimals: 8, mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', sample: 100_000n },
}
const marketOf = market => { if (!MARKETS[market]) throw new Error('market is sol, eth or btc'); return MARKETS[market] }
const EVENT = address('37hJBDnntwqhGbK7L6M1bLyvccj4u55CCUiLPdYkiqBN')
export const MIN_COLLATERAL = 10_000_000n   // Jupiter wants at least $10 to open a position
export const MAX_LEVERAGE = 5
export const RENT_ROOM = 8_000_000n         // SOL a request may take from the vault for its accounts
export const PRICE_ROOM = 200n              // basis points the fill price may be worse than the price shown
const SIDE = { long: 1, short: 2 }

const enc = getAddressEncoder()
const text = new TextEncoder()
const disc = name => sha256(text.encode('global:' + name)).subarray(0, 8)
const u64 = v => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return b }
const join = (...parts) => Uint8Array.from(parts.flatMap(p => [...p]))
const pda = async (program, seeds) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0]
const ata = (owner, mint) => pda(ATA_PROGRAM, [enc.encode(owner), enc.encode(TOKEN_PROGRAM), enc.encode(mint)])
/** A long is backed by the market's own token, a short by USDC. You pay and get back USDC either way. */
const collateralOf = (side, market) => side === 'long' ? CUSTODY[market] : CUSTODY.usdc

export async function positionAddress(authority, side, market = 'sol') {
  marketOf(market)
  if (!SIDE[side]) throw new Error('side is long or short')
  return pda(PERPS_PROGRAM, ['position', ...[authority, POOL, CUSTODY[market], collateralOf(side, market)].map(a => enc.encode(a)), Uint8Array.of(SIDE[side])])
}

/** USD figures have 6 decimals. A position that is not open reads as size 0. */
export async function readPosition(chain, authority, side, market = 'sol') {
  const account = await positionAddress(authority, side, market), a = await chain.account(account)
  const at = o => a ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(o, true) : 0n
  const size = at(161)
  return { market, side, account, size, collateral: size ? at(169) : 0n, price: size ? at(153) : 0n }
}

/** Profit or loss in USD (6 decimals) at `price`, before fees. */
export const profit = (p, price) => p.size && p.price ? p.size * (p.side === 'long' ? price - p.price : p.price - price) / p.price : 0n

/** The worst fill price a request allows, from the price shown. */
export const priceLimit = (price, side, change) => price * (10_000n + ((side === 'long') === (change === 'open') ? PRICE_ROOM : -PRICE_ROOM)) / 10_000n

/**
 * The action of an open or close request. `mint` is what you pay with and get back (USDC).
 * open: { authority, side, market, mint, collateral, size, price }   close: { authority, side, market, mint, price }
 */
export async function perpsRequest(change, { authority, side, market = 'sol', mint, collateral = 0n, size = 0n, price, counter }) {
  const position = await positionAddress(authority, side, market), { decimals } = marketOf(market)
  if (counter === undefined) counter = BigInt(new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getUint32(0))
  const request = await pda(PERPS_PROGRAM, ['position_request', enc.encode(position), u64(counter), Uint8Array.of(change === 'open' ? 1 : 2)])
  const funds = await ata(authority, mint), requestFunds = await ata(request, mint)
  const limit = priceLimit(price, side, change)
  // A long opened with USDC is swapped to the market's token by the keeper: ask for no less than this many of its units.
  const least = change === 'open' && side === 'long' ? collateral * 10n ** BigInt(decimals) / price * (10_000n - PRICE_ROOM) / 10_000n : null
  const data = change === 'open'
    ? join(disc('create_increase_position_market_request'), u64(size), u64(collateral), [SIDE[side]], u64(limit), least === null ? [0] : [1, ...u64(least)], u64(counter))
    : join(disc('create_decrease_position_market_request'), u64(0), u64(0), u64(limit), [0], [1, 1], u64(counter))
  const w = a => ({ address: a, writable: true, signer: false }), n = a => ({ address: a, writable: false, signer: false })
  const accounts = [{ address: authority, signer: true, writable: true }, w(funds), n(await pda(PERPS_PROGRAM, ['perpetuals'])), n(POOL),
    change === 'open' ? w(position) : n(position), w(request), w(requestFunds), n(CUSTODY[market]), n(collateralOf(side, market)), n(mint),
    n(PERPS_PROGRAM), n(TOKEN_PROGRAM), n(ATA_PROGRAM), n(SYSTEM_PROGRAM), n(EVENT), n(PERPS_PROGRAM)]
  return { action: { program: PERPS_PROGRAM, data, accounts }, request, requestFunds, funds, position, limit }
}
export { WSOL }
