// Pump.fun launches from a BloxVault, and the 80/20 creator fee split.
import { address, getAddressEncoder, getProgramDerivedAddress, createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit'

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
export async function launch({ engine, keys, vault, feeProgram, guard, solHeld, coin }) {
  const bad = problem(coin)
  if (bad) throw new Error(bad)
  const seed = crypto.getRandomValues(new Uint8Array(32)), mint = (await createKeyPairSignerFromPrivateKeyBytes(seed)).address
  const fees = await feeAddress(feeProgram, vault.authority, mint)
  const ix = await createInstruction({ mint, user: vault.authority, creator: fees, ...coin })
  const action = { program: PUMP, data: ix.data, accounts: ix.accounts, floors: [{ account: vault.authority, atLeast: solHeld - LAUNCH_ROOM }], guard }
  // Self-signed only: the new coin's one-time key never leaves this device.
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

/** Move a coin's waiting creator fees from Pump to its fee address, then split them 80/20. Anyone can send these. */
export async function collectInstructions({ feeProgram, platform, vault, mint }) {
  const fees = await feeAddress(feeProgram, vault, mint)
  const creatorVault = await pda(PUMP, ['creator-vault', enc.encode(fees)])
  const w = a => ({ address: address(a), role: 1 }), r = a => ({ address: address(a), role: 0 })
  return [
    { programAddress: PUMP, data: new Uint8Array([207, 17, 138, 242, 4, 34, 19, 56]), accounts: [w(fees), w(await ata(fees, WSOL, TOKEN)),
      w(creatorVault), w(await ata(creatorVault, WSOL, TOKEN)), r(WSOL), r(TOKEN), r(ATA_PROGRAM), r(SYSTEM), r(await pda(PUMP, ['__event_authority'])), r(PUMP)] },
    { programAddress: address(feeProgram), data: new Uint8Array(0), accounts: [w(fees), w(vault), r(mint), w(platform), r(SYSTEM)] },
  ]
}

/** Creator fees waiting for one coin, in lamports, and the vault's 80% of them. */
export async function waitingFees({ chain, feeProgram, vault, mint }) {
  const fees = await feeAddress(feeProgram, vault, mint)
  const held = async a => (await chain.account(a))?.lamports ?? 0n
  const creatorVault = await pda(PUMP, ['creator-vault', enc.encode(fees)])
  const floor = await chain.rent(0), inPump = await held(creatorVault)
  const total = (inPump > floor ? inPump - floor : 0n) + await held(fees)
  return { total, yours: total * 8000n / 10000n }
}

export const collect = async ({ engine, keys, ...of }) => engine.fromSetup(keys, () => collectInstructions(of))

/** True when `mint` is a coin launched for `vault` through `feeProgram` that links to `uri`: Pump's curve names the fee
    address as its creator, and the mint carries that link. Read from the chain, so a listing can not be made up. */
export async function isLaunched(chain, { feeProgram, vault, mint, uri }) {
  const [coin, curve, fees] = await Promise.all([chain.account(address(mint)), pda(PUMP, ['bonding-curve', enc.encode(address(mint))]).then(a => chain.account(a)), feeAddress(feeProgram, vault, mint)])
  if (coin?.owner !== TOKEN_2022 || curve?.owner !== PUMP) return false
  const creator = curve.data.subarray(49, 81), want = enc.encode(fees)
  return want.every((b, i) => creator[i] === b) && new TextDecoder().decode(coin.data).includes(uri)
}
