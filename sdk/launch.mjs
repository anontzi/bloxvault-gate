// Pump.fun launches from a BloxVault, and the 80/20 creator fee split.
import { getAddressDecoder, address, getAddressEncoder, getProgramDerivedAddress, createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit'

const PUMP = address('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P')
const SYSTEM = address('11111111111111111111111111111111')
const TOKEN_2022 = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const MAYHEM = address('MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e')
const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const WSOL = address('So11111111111111111111111111111111111111112')
const enc = getAddressEncoder(), utf8 = new TextEncoder()

/** What creating a coin takes out of the vault, with room to spare (the test run used 0.0031 SOL). */
export const LAUNCH_ROOM = 10_000_000n
export const LIMITS = { name: 32, symbol: 10 }

const str = s => { const b = utf8.encode(s), n = new Uint8Array(4); new DataView(n.buffer).setUint32(0, b.length, true); return [...n, ...b] }
const pda = async (programAddress, seeds) => (await getProgramDerivedAddress({ programAddress, seeds }))[0]

/** Where a coin's creator fees collect: the fee program's address for this vault and coin. */
export const feeAddress = (feeProgram, vault, mint) => pda(address(feeProgram), ['fees', enc.encode(address(vault)), enc.encode(address(mint))])

/** Check the form. Returns what is wrong, or ''. */
export function problem({ name, symbol, uri }) {
  if (!name) return 'Give your coin a name.'
  if (utf8.encode(name).length > LIMITS.name) return `The name is longer than ${LIMITS.name} characters.`
  if (!symbol) return 'Give your coin a ticker.'
  if (utf8.encode(symbol).length > LIMITS.symbol) return `The ticker is longer than ${LIMITS.symbol} characters.`
  if (uri !== undefined && (!/^https:\/\//.test(uri) || uri.length > 120)) return 'The coin file link is not valid.'
  return ''
}

/**
 * Create a coin from the vault with one approval. The vault pays and signs; the creator is the fee address, so no
 * wallet holds the fees. `engine` is the vault engine,
 */
/** Every coin launched here has an address ending in this, exactly in this case. */
export const SUFFIX = 'BLoX'

/** `seed` is the 32 byte one-time key of the coin's address, from the server's `/mint`. */
export async function launch({ engine, keys, vault, feeProgram, guard, solHeld, coin, seed }) {
  const bad = problem(coin)
  if (bad) throw new Error(bad)
  if (seed?.length !== 32) throw new Error('No coin address is ready. Try again.')
  const mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address
  if (!mint.endsWith(SUFFIX)) throw new Error(`The coin address must end in ${SUFFIX}.`)
  const fees = await feeAddress(feeProgram, vault.authority, mint)
  const ix = await createInstruction({ mint, user: vault.authority, creator: fees, ...coin })
  const action = { program: PUMP, data: ix.data, accounts: ix.accounts, floors: [{ account: vault.authority, atLeast: solHeld - LAUNCH_ROOM }], guard }
  // Self-signed only: this device signs with the coin's one-time key.
  const done = await engine.order(keys, action, { mode: 'self', extra: seed })
  return { ...done, mint, fees }
}

const ata = (owner, mint, tokenProgram) => pda(ATA_PROGRAM, [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)])
const ro = a => ({ address: a, signer: false, writable: false }), rw = a => ({ address: a, signer: false, writable: true })

/** Pump's `create_v2` for a SOL coin: no mayhem mode, no cashback, the standard fee schedule, no holder rewards. */
export async function createInstruction({ mint, user, creator, name, symbol, uri }) {
  const [authority, curve, global, event, params, solVault, state] = await Promise.all([
    pda(PUMP, ['mint-authority']), pda(PUMP, ['bonding-curve', enc.encode(mint)]), pda(PUMP, ['global']), pda(PUMP, ['__event_authority']),
    pda(MAYHEM, ['global-params']), pda(MAYHEM, ['sol-vault']), pda(MAYHEM, ['mayhem-state', enc.encode(mint)])])
  const data = new Uint8Array([214, 144, 76, 236, 95, 139, 49, 180, ...str(name), ...str(symbol), ...str(uri), ...enc.encode(address(creator)), ...new Array(11).fill(0)])
  return { data, accounts: [
    { address: mint, signer: true, writable: true }, ro(authority), rw(curve), rw(await ata(curve, mint, TOKEN_2022)), ro(global),
    { address: user, signer: true, writable: true }, ro(SYSTEM), ro(TOKEN_2022), ro(ATA_PROGRAM), rw(MAYHEM), ro(params), rw(solVault), rw(state),
    rw(await ata(solVault, mint, TOKEN_2022)), ro(event), ro(PUMP)] }
}

const AMM = address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA')
const u64 = (data, at) => data && data.length >= at + 8 ? new DataView(data.buffer, data.byteOffset).getBigUint64(at, true) : 0n

/** The accounts that hold a coin's price: Pump's curve, and its PumpSwap pool after graduation. */
export async function coinAccounts(mint) {
  const coin = address(mint)
  const [curve, poolAuthority] = await Promise.all([pda(PUMP, ['bonding-curve', enc.encode(coin)]), pda(PUMP, ['pool-authority', enc.encode(coin)])])
  const pool = await pda(AMM, ['pool', new Uint8Array(2), enc.encode(poolAuthority), enc.encode(coin), enc.encode(WSOL)])
  return { curve, pool, AMM, base58: bytes => getAddressDecoder().decode(bytes) }
}

/** Where a coin's creator fees can wait: on Pump's curve, and after graduation in its PumpSwap pool and vault. */
async function feePlaces({ chain, feeProgram, vault, mint }) {
  const coin = address(mint), fees = await feeAddress(feeProgram, vault, mint)
  const [curve, creatorVault, ammVault, poolAuthority] = await Promise.all([pda(PUMP, ['bonding-curve', enc.encode(coin)]),
    pda(PUMP, ['creator-vault', enc.encode(fees)]), pda(AMM, ['creator_vault', enc.encode(fees)]), pda(PUMP, ['pool-authority', enc.encode(coin)])])
  const pool = await pda(AMM, ['pool', new Uint8Array(2), enc.encode(poolAuthority), enc.encode(coin), enc.encode(WSOL)])
  const ammWsol = await ata(ammVault, WSOL, TOKEN)
  const [curveAccount, vaultAccount, poolAccount, wsolAccount, feeAccount, floor] = await Promise.all([
    ...[curve, creatorVault, pool, ammWsol, fees].map(a => chain.account(a)), chain.rent(0)])
  const inPump = vaultAccount?.lamports ?? 0n
  return {
    coin, fees, curve, creatorVault, ammVault, ammWsol, pool, graduated: poolAccount?.owner === AMM,
    onCurve: u64(curveAccount?.data, 125),                 // left on the curve until swept into Pump's creator vault
    inPool: poolAccount?.owner === AMM ? u64(poolAccount.data, 279) : 0n,   // left in the pool until swept
    inAmmVault: u64(wsolAccount?.data, 64),                // wrapped SOL waiting in PumpSwap's creator vault
    inPump: inPump > floor ? inPump - floor : 0n,
    atFees: feeAccount?.lamports ?? 0n,
  }
}

/** Bring a coin's waiting creator fees to its fee address from wherever they are, then split them 80/20. Anyone can
    send these; `payer` is the signer who does. */
export async function collectInstructions({ chain, feeProgram, platform, vault, mint, payer }) {
  const at = await feePlaces({ chain, feeProgram, vault, mint })
  const w = a => ({ address: address(a), role: 1 }), r = a => ({ address: address(a), role: 0 })
  const pays = { address: payer.address, role: 3, signer: payer }
  const SWEEP = new Uint8Array([32, 246, 191, 52, 8, 201, 73, 186])
  const creatorWsol = await ata(at.creatorVault, WSOL, TOKEN), event = await pda(PUMP, ['__event_authority']), ammEvent = await pda(AMM, ['__event_authority'])
  const list = []
  if (at.onCurve > 0n) list.push({ programAddress: PUMP, data: SWEEP, accounts: [pays, r(await pda(PUMP, ['global'])), r(at.coin), r(WSOL), r(TOKEN), r(ATA_PROGRAM), r(SYSTEM),
    w(at.curve), w(await ata(at.curve, WSOL, TOKEN)), w(at.creatorVault), w(creatorWsol), r(event), r(PUMP)] })
  if (at.inPool > 0n) list.push({ programAddress: AMM, data: SWEEP, accounts: [pays, r(await pda(AMM, ['global_config'])), w(at.pool), r(WSOL), r(TOKEN),
    w(await ata(at.pool, WSOL, TOKEN)), r(at.ammVault), w(at.ammWsol), r(SYSTEM), r(ATA_PROGRAM), r(ammEvent), r(AMM)] })
  if (at.inPool + at.inAmmVault > 0n) list.push({ programAddress: AMM, data: new Uint8Array([1, 33, 78, 185, 33, 67, 44, 92]), accounts: [pays, r(WSOL), r(TOKEN), r(SYSTEM), r(ATA_PROGRAM),
    r(at.fees), w(at.ammVault), w(at.ammWsol), w(at.creatorVault), w(creatorWsol), r(ammEvent), r(AMM)] })
  list.push({ programAddress: PUMP, data: new Uint8Array([207, 17, 138, 242, 4, 34, 19, 56]), accounts: [w(at.fees), w(await ata(at.fees, WSOL, TOKEN)),
    w(at.creatorVault), w(creatorWsol), r(WSOL), r(TOKEN), r(ATA_PROGRAM), r(SYSTEM), r(event), r(PUMP)] })
  list.push({ programAddress: address(feeProgram), data: new Uint8Array(0), accounts: [w(at.fees), w(vault), r(mint), w(platform), r(SYSTEM)] })
  return list
}

/** Creator fees waiting for one coin, in lamports, and the vault's 80% of them. */
export async function waitingFees({ chain, feeProgram, vault, mint }) {
  const at = await feePlaces({ chain, feeProgram, vault, mint })
  const total = at.onCurve + at.inPool + at.inAmmVault + at.inPump + at.atFees
  return { total, yours: total * 8000n / 10000n, graduated: at.graduated }
}

export const collect = async ({ engine, keys, ...of }) => engine.fromSetup(keys, payer => collectInstructions({ ...of, payer }))

/** True when `mint` is a coin launched for `vault` through `feeProgram` that links to `uri`: Pump's curve names the fee
    address as its creator, and the mint carries that link. Read from the chain, so a listing can not be made up. */
export async function isLaunched(chain, { feeProgram, vault, mint, uri }) {
  const [coin, curve, fees] = await Promise.all([chain.account(address(mint)), pda(PUMP, ['bonding-curve', enc.encode(address(mint))]).then(a => chain.account(a)), feeAddress(feeProgram, vault, mint)])
  if (coin?.owner !== TOKEN_2022 || curve?.owner !== PUMP) return false
  const creator = curve.data.subarray(49, 81), want = enc.encode(fees)
  return want.every((b, i) => creator[i] === b) && new TextDecoder().decode(coin.data).includes(uri)
}
