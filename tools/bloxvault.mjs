#!/usr/bin/env node
// BloxVault from the terminal, on Solana mainnet. Use only the vault commands, or add the DeFi ones when you want them.
//   node tools/bloxvault.mjs help
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'node:crypto'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { join, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getAddressEncoder } from '@solana/kit'
import { createVaultEngine, keysFromSeed, ataOf } from '../sdk/vault3.mjs'
import { TOKEN_PROGRAM } from '../sdk/index.mjs'
import { rpcChain } from '../sdk/rpc.mjs'
import { maxBridgeFee, DOMAIN } from '../sdk/cctp.mjs'
import { MIN_COLLATERAL, MAX_LEVERAGE, profit } from '../sdk/perps.mjs'
import { launch, collect, waitingFees, problem, LAUNCH_ROOM } from '../sdk/launch.mjs'
import { seedToWords, wordsToSeed } from './words.mjs'

export const MAINNET = {
  vector: true,   // new vaults approve orders through Blueshift's Vector program (ML-DSA-44)
  network: 'mainnet',
  lean: 'TSzJMe5ayZsTfEDk43USkwuQXseC4NbrneZrkot8krH',
  executor: '9i9q7tvUqJ1gCASrXMGA9EGdweBS8AQpn6cwHYC2Fb4C',
  guard: '9SMFvPQ4fYW5f2iutEcHsFjXPguyzqPQALKn4JQk4foa',
  scratch: '9j69TeTCmgJDoHj8zSFAt7zGf2RczMaTEJRtTMfHKqkZ',
  burnMint: 'FTm1bfhjFwbecFL5EeFXb5hU6Rj6jnV72szmAMWFpump',
  pool: { address: 'Ek2LqUWXzBt3rLu7W8qZo5GBq8Piz2KKPv8qhrLesTKX', base: 'GMos6VveSZsqH51HcFTCScLDzA3wVB1xcJT3AfuFj4jE', quote: '7gxKf98yiPLqVYhfXRV6J9zJ6UNTXQGKvpP5t4ca3WyE' },
  usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  feeProgram: 'CXFbtTkYgk9SHP5AL3jVm3BjacNtdCf2JGmKqndnsmVJ',
  platform: 'HUV9A9SNTegBpe9oz2z618CHQu9AT8S27wXCLLAFRVaL',
}
const RELAYER = 'https://relay.brainblox.world/v3'
const LAUNCH_FILES = 'https://vault-relay.brainblox.world/launch'   // coin pictures, the coin list and addresses ending in BLoX
const WSOL = 'So11111111111111111111111111111111111111112'

export const HELP = `BloxVault from the terminal. Not audited, contracts are still upgradeable: keep amounts small.

YOUR KEY (needed once)
  new                      make a new key and show its 24 words
  restore                  use the 24 words you already have
  words                    show the 24 words again

1. VAULT (Solana). Enough on its own
  status                   your addresses and what the vault holds
  create                   make the vault (send SOL to the setup address first)
  send <sol|usdc|bblx|mint> <amount> <address>
  close                    close an empty vault and get the rent back
  sweep <address>          take back SOL left on the setup address

2. DEFI (Solana, optional)
  swap <from> <to> <amount>                 sol, usdc, bblx or a mint address
  perps                                     SOL price and your positions
  perps long|short <usdc> <leverage>        open on Jupiter Perps (at least 10 USDC, 1.1 to ${MAX_LEVERAGE}x)
  perps close long|short
  bridge <usdc> <xlayer|0x address>         USDC from the Solana vault to X Layer
  launch --name N --ticker T --image file [--about text] [--x url] [--telegram url] [--website url]
  fees [mint]                               creator fees of your coins; with a mint, collect them

3. X LAYER (optional, a separate vault, gas is paid in OKB)
  xlayer                                    its addresses and what it holds
  xlayer create                             put the X Layer vault on chain
  xlayer send <usdc|okb> <amount> <0x address>
  xlayer bridge <usdc|all>                  USDC from the X Layer vault back to your Solana vault
  xlayer sweep <0x address>                 take back OKB left on the owner wallet

Deposit to a vault by sending to the vault address shown by "status" or "xlayer". Every Solana order burns 69 BBLX.`

// ---- small helpers ---------------------------------------------------------------------------------------------
export const toUnits = (s, dec) => {
  const m = String(s ?? '').match(new RegExp(`^(\\d+)(?:\\.(\\d{0,${dec}}))?$`))
  const v = m ? BigInt(m[1]) * 10n ** BigInt(dec) + BigInt((m[2] || '').padEnd(dec, '0') || 0) : 0n
  if (v <= 0n) throw new Error(`"${s ?? ''}" is not an amount (use a dot for decimals, up to ${dec} places)`)
  return v
}
export const fmt = (raw, dec) => { const neg = raw < 0n, s = String(neg ? -raw : raw).padStart(dec + 1, '0'); return (neg ? '-' : '') + (dec ? `${s.slice(0, -dec)}.${s.slice(-dec)}`.replace(/\.?0+$/, '') : s) }
const address = a => { if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a || '')) throw new Error(`"${a ?? ''}" is not a Solana address`); return a }
const flags = args => {
  const out = {}
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith('--') || args[i + 1] === undefined) throw new Error(`expected --name value pairs, got "${args[i]}"`)
    out[args[i].slice(2)] = args[i + 1]
  }
  return out
}

// ---- the key file: the seed, encrypted with your password ------------------------------------------------------
const home = () => process.env.BLOXVAULT_HOME || join(homedir(), '.bloxvault')
const keyFile = () => join(home(), 'key.json')
const kdf = (password, salt) => scryptSync(password, salt, 32, { N: 2 ** 16, r: 8, p: 1, maxmem: 2 ** 27 })
export function lockSeed(seed, password) {
  const salt = randomBytes(16), iv = randomBytes(12), c = createCipheriv('aes-256-gcm', kdf(password, salt), iv)
  const data = Buffer.concat([c.update(seed), c.final()])
  return { v: 1, salt: salt.toString('hex'), iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), data: data.toString('hex') }
}
export function unlockSeed(box, password) {
  const h = s => Buffer.from(s, 'hex'), d = createDecipheriv('aes-256-gcm', kdf(password, h(box.salt)), h(box.iv))
  d.setAuthTag(h(box.tag))
  try { return Uint8Array.from(Buffer.concat([d.update(h(box.data)), d.final()])) } catch { throw new Error('wrong password') }
}

// ---- questions; what you type for a password or the words is not shown ------------------------------------------
function terminal() {
  let rl, hidden = false
  const lines = [], waiting = []
  const open = () => {
    if (rl) return
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY })
    const write = rl._writeToOutput?.bind(rl)
    if (write) rl._writeToOutput = s => { if (!hidden || s.includes('\n')) write(s) }
    rl.on('line', l => waiting.length ? waiting.shift()(l) : lines.push(l))
    rl.on('close', () => waiting.splice(0).forEach(w => w('')))
  }
  return {
    ask(question, secret = false) {
      open(); process.stdout.write(question); hidden = secret
      return new Promise(res => lines.length ? res(lines.shift()) : waiting.push(res)).then(a => { hidden = false; if (secret) process.stdout.write('\n'); return a.trim() })
    },
    done() { rl?.close() },
  }
}

async function saveKey(seed, ask) {
  const password = await ask('Choose a password for this computer (at least 12 characters): ', true)
  if (password.length < 12) throw new Error('the password needs at least 12 characters')
  if (await ask('Type it again: ', true) !== password) throw new Error('the two passwords are not the same')
  mkdirSync(home(), { recursive: true, mode: 0o700 })
  writeFileSync(keyFile(), JSON.stringify(lockSeed(seed, password)), { mode: 0o600, flag: 'wx' })
}
async function loadSeed(ask) {
  if (!existsSync(keyFile())) throw new Error('no key on this computer yet: run "new" or "restore"')
  return unlockSeed(JSON.parse(readFileSync(keyFile(), 'utf8')), await ask('Password: ', true))
}

// ---- the commands ----------------------------------------------------------------------------------------------
export async function run(argv, { ask, say = console.log, env = process.env, deps = {} }) {
  const [command = 'help', ...args] = argv
  if (command === 'help' || command === '--help') return say(HELP)
  const known = ['new', 'restore', 'words', 'status', 'create', 'send', 'close', 'sweep', 'swap', 'bridge', 'perps', 'launch', 'fees', 'xlayer']
  if (!known.includes(command)) throw new Error(`unknown command "${command}" (see "help")`)

  if (command === 'new' || command === 'restore') {
    if (existsSync(keyFile())) throw new Error(`there is already a key in ${keyFile()}. Move it away first if you want another one.`)
    if (command === 'restore') { await saveKey(wordsToSeed(await ask('Your 24 words (not shown): ', true)), ask); return say('Key saved. Run "status".') }
    const seed = Uint8Array.from(randomBytes(32))
    await saveKey(seed, ask)
    say('\nWrite these 24 words on paper. Anyone who has them owns the vault, and nobody can bring them back for you.\n')
    say(seedToWords(seed).map((w, i) => `${String(i + 1).padStart(2)}. ${w}`).join('\n'))
    return say('\nThen run "status".')
  }
  if (command === 'words') {
    const seed = await loadSeed(ask)
    return say(seedToWords(seed).map((w, i) => `${String(i + 1).padStart(2)}. ${w}`).join('\n'))
  }

  const relayer = env.BLOXVAULT_RELAYER || RELAYER
  const config = deps.config || MAINNET
  const chain = deps.chain || rpcChain(env.BLOXVAULT_RPC || relayer + '/rpc')
  const fetcher = deps.fetch || fetch
  const json = async (url, init) => {
    const r = await fetcher(url, init), j = await r.json().catch(() => ({ error: 'the server did not answer' }))
    if (j.error) throw new Error(j.error.message || j.error)
    return j
  }
  const quote = deps.quote || (q => json(`${relayer}/quote?${new URLSearchParams(q)}`))
  const engine = createVaultEngine({ config, chain, quote, wait: () => new Promise(r => setTimeout(r, 1500)) })
  const keys = await keysFromSeed(await (deps.seed ? deps.seed() : loadSeed(ask)))
  const setup = keys.vaultKey.address
  const vault = await engine.find(keys)
  const coinsFile = join(home(), 'coins.json')
  const coins = () => { try { return JSON.parse(readFileSync(coinsFile, 'utf8')) } catch { return [] } }

  const confirm = async rows => {
    say('')
    for (const [k, v] of rows) say(`  ${k.padEnd(14)} ${v}`)
    if (await ask('\nType yes to go ahead: ') !== 'yes') throw new Error('cancelled, nothing was sent')
  }
  const sent = r => say(`Done: https://solscan.io/tx/${r.signature ?? r}`)
  const needOpen = () => { if (vault.status !== 'open') throw new Error('there is no vault yet: run "create"') }
  const mintOf = t => ({ sol: WSOL, usdc: config.usdcMint, bblx: config.burnMint })[String(t).toLowerCase()] || address(t)
  const decimalsOf = async mint => mint === WSOL ? 9 : (await engine.tokenInfo(mint)).decimals
  const nameOf = mint => mint === WSOL ? 'SOL' : mint === config.usdcMint ? 'USDC' : mint === config.burnMint ? 'BBLX' : mint
  const burns = '69 BBLX burned'
  // One top-up covers opening, 0.02 SOL in the vault and some fees at the setup address.
  const VAULT_SOL = 20_000_000n, topUp = cost => cost < 110_000_000n ? 110_000_000n : cost

  if (command === 'status') {
    say(`Setup address  ${setup}   (${fmt(await engine.setupBalance(keys), 9)} SOL, pays network fees)`)
    if (vault.status !== 'open') return say(`Vault          not made yet. Send ${fmt(topUp(await engine.openCost()), 9)} SOL to the setup address, then run "create".`)
    const h = await engine.holdings(vault)
    say(`Vault address  ${vault.authority}   (deposit here)`)
    say(`\n  SOL   ${fmt(h.sol, 9)}\n  BBLX  ${fmt(h.bblx, 6)}   (${h.bblx / h.burnPerOrder} orders left)`)
    for (const t of h.tokens) say(`  ${nameOf(t.mint)}  ${fmt(t.amount, t.decimals)}`)
    return
  }
  if (command === 'create') {
    if (vault.status === 'open') return say(`The vault is already there: ${vault.authority}`)
    const cost = vault.status === 'new' ? topUp(await engine.openCost(keys)) : await engine.openCost(keys), have = await engine.setupBalance(keys)
    if (vault.status === 'new' && have < cost) return say(`Send at least ${fmt(cost - have, 9)} more SOL to ${setup}, then run "create" again.`)
    await confirm([['Make a vault', 'Solana mainnet'], ['Paid by', setup], ['Costs about', `${fmt(cost, 9)} SOL (rent, fees, 0.02 SOL of BBLX, 0.02 SOL into the vault; the rest stays for fees)`]])
    const opened = await engine.open(keys, (stage, i) => say(stage === 'create' ? 'Creating the account…' : stage === 'buy' ? 'Buying the first BBLX…' : `Preparing ${i + 1}/21…`))
    // Move a little SOL into the new vault, so it can be used right away. If it cannot, the SOL stays at the setup address.
    if (await engine.setupBalance(keys) >= VAULT_SOL + 5_000_000n) {
      const data = new Uint8Array(12), d = new DataView(data.buffer)
      d.setUint32(0, 2, true); d.setBigUint64(4, VAULT_SOL, true)   // System Program transfer
      try {
        await engine.fromSetup(keys, payer => [{ programAddress: '11111111111111111111111111111111', data,
          accounts: [{ address: payer.address, role: 3, signer: payer }, { address: opened.authority, role: 1 }] }])
        say(`${fmt(VAULT_SOL, 9)} SOL moved into the vault.`)
      } catch { say('The SOL for the vault stays at the setup address for now.') }
    }
    return say(`\nVault made. Deposit address: ${opened.authority}`)
  }
  if (command === 'sweep') {
    const to = address(args[0]), have = await engine.setupBalance(keys)
    await confirm([['Send back', `${fmt(have - 5000n, 9)} SOL from the setup address`], ['To', to]])
    await engine.sweep(keys, to)
    return say('Done.')
  }
  if (command === 'fees') {
    const mine = coins()
    if (!args[0]) {
      if (!mine.length) return say('No coin launched from this computer. Use "fees <mint>" for a coin launched elsewhere.')
      for (const c of mine) say(`${c.symbol}  ${c.mint}  your share waiting: ${fmt((await waitingFees({ chain, feeProgram: config.feeProgram, vault: vault.authority, mint: c.mint })).yours, 9)} SOL`)
      return
    }
    needOpen()
    const mint = address(args[0]), w = await waitingFees({ chain, feeProgram: config.feeProgram, vault: vault.authority, mint })
    if (!w.total) return say('No fees waiting for this coin.')
    await confirm([['Collect fees', mint], ['To your vault', `${fmt(w.yours, 9)} SOL (80%)`], ['Network fee', 'from the setup address']])
    return sent(await collect({ engine, keys, chain, feeProgram: config.feeProgram, platform: config.platform, vault: vault.authority, mint }))
  }

  const circleFee = async (from, to, amount, setup) => {
    const quoted = await json(`https://iris-api.circle.com/v2/burn/USDC/fees/${from}/${to}?forward=true${setup ? '&includeRecipientSetup=true' : ''}`)
    const fast = Array.isArray(quoted) && quoted.find(f => f.finalityThreshold === 1000)
    if (!fast) throw new Error('Circle did not give a fee for this route right now')
    return maxBridgeFee(amount, fast)
  }
  // Loaded only for X Layer commands, so a vault-only user never touches it.
  const xlayer = async () => {
    const x = await import('./xlayer.mjs')
    const side = await x.openXLayer({ config: deps.xconfig, seed: keys.seed, mldsa: keys.mldsa, keyFile: env.BLOXVAULT_XKEY })
    return { ...side, evm: x.evm, explorer: (deps.xconfig || x.XLAYER).explorer }
  }
  if (command === 'xlayer') {
    const [what, ...rest] = args
    if (what && !['create', 'send', 'bridge', 'sweep'].includes(what)) throw new Error(`unknown X Layer command "${what}" (see "help")`)
    const x = await xlayer(), s = await x.engine.state()
    const done = r => say(`Done: ${x.explorer}/tx/${r.hash ?? r}`)
    if (!what) {
      say(`Owner wallet   ${x.owner}   (${fmt(s.gas, 18)} OKB, pays gas)`)
      say(`Vault address  ${x.vault}   (${s.created ? 'made' : 'not made yet: send OKB to the owner wallet, then run "xlayer create"'})`)
      return say(`\n  USDC  ${fmt(s.usdc, 6)}\n  OKB   ${fmt(s.coin, 18)}`)
    }
    if (what === 'sweep') {
      const to = rest[0]
      if (!/^0x[0-9a-fA-F]{40}$/.test(to || '')) throw new Error(`"${to ?? ''}" is not an EVM address`)
      await confirm([['Send back', `the OKB on ${x.owner}`], ['To', to]])
      const r = await x.sweep(to)
      return r ? done(r) : say('Nothing to take back.')
    }
    if (!s.gas) throw new Error(`send a little OKB to ${x.owner} first, for gas`)
    if (what === 'create') {
      if (s.created) return say(`The X Layer vault is already there: ${x.vault}`)
      await confirm([['Make a vault', 'X Layer'], ['Address', x.vault], ['Gas paid by', x.owner]])
      await x.engine.create()
      return say(`Vault made: ${x.vault}`)
    }
    if (!s.created) throw new Error('there is no X Layer vault yet: run "xlayer create"')
    if (what === 'send') {
      const [token, amountText, to] = rest, coin = String(token).toLowerCase()
      if (coin !== 'usdc' && coin !== 'okb') throw new Error('send "usdc" or "okb"')
      const amount = toUnits(amountText, coin === 'usdc' ? 6 : 18)
      if (!/^0x[0-9a-fA-F]{40}$/.test(to || '')) throw new Error(`"${to ?? ''}" is not an EVM address`)
      if (amount > (coin === 'usdc' ? s.usdc : s.coin)) throw new Error(`the X Layer vault holds less than that`)
      await confirm([['Send', `${amountText} ${coin.toUpperCase()} on X Layer`], ['To', to]])
      return done(await x.engine.order(coin === 'okb' ? x.evm.sendNative(to, amount) : x.evm.sendToken(x.evm.USDC[196], to, amount), { mode: 'self' }))
    }
    // bridge: X Layer -> the Solana vault
    needOpen()
    const amount = rest[0] === 'all' ? s.usdc : toUnits(rest[0], 6)
    if (!amount || amount > s.usdc) throw new Error(`the X Layer vault holds ${fmt(s.usdc, 6)} USDC`)
    const bytes32 = a => '0x' + Buffer.from(getAddressEncoder().encode(a)).toString('hex')
    const usdcAccount = await ataOf(vault.authority, config.usdcMint, TOKEN_PROGRAM)
    const exists = await engine.hasAccount(usdcAccount)
    const maxFee = await circleFee(37, 5, amount, !exists)
    if (maxFee >= amount) throw new Error(`Circle's fee (${fmt(maxFee, 6)} USDC) is not less than the amount`)
    await confirm([['Bridge', `${fmt(amount, 6)} USDC from X Layer to Solana`], ['To', `your vault ${vault.authority}`], ['Circle takes', `at most ${fmt(maxFee, 6)} USDC`], ['Gas', 'paid in OKB by the owner wallet']])
    return done(await x.engine.order(x.evm.bridgeUsdc(196, bytes32(usdcAccount), amount, maxFee, exists ? undefined : bytes32(vault.authority)), { mode: 'self' }))
  }

  needOpen()
  if (command === 'send') {
    const [token, amountText, toText] = args
    const mint = mintOf(token), amount = toUnits(amountText, await decimalsOf(mint)), to = address(toText)
    await confirm([['Send', `${amountText} ${nameOf(mint)}`], ['To', to], ['Also', burns]])
    return sent(mint === WSOL ? await engine.sendSol(keys, to, amount, 'self') : await engine.sendToken(keys, mint, to, amount, 'self'))
  }
  if (command === 'swap') {
    const from = mintOf(args[0]), to = mintOf(args[1])
    if (from === to) throw new Error('pick two different tokens')
    const amount = toUnits(args[2], await decimalsOf(from)), dec = await decimalsOf(to)
    const q = await engine.price(keys, from, to, amount)
    await confirm([['Swap', `${args[2]} ${nameOf(from)}`], ['You get about', `${fmt(q.out, dec)} ${nameOf(to)}`], ['At least', `${fmt(q.min, dec)} ${nameOf(to)}`], ['Route', q.route.join(' > ')], ['Also', burns]])
    return sent(await engine.swap(keys, q, 'self'))
  }
  if (command === 'bridge') {
    const amount = toUnits(args[0], 6)
    const evm = args[1] === 'xlayer' ? (await xlayer()).vault : args[1]
    if (!/^0x[0-9a-fA-F]{40}$/.test(evm || '')) throw new Error(`"${evm ?? ''}" is not an EVM address (or write "xlayer" for your own X Layer vault)`)
    const maxFee = await circleFee(5, DOMAIN.xlayer, amount, false)
    const { rent } = await engine.bridgeCost('self')
    await confirm([['Bridge', `${args[0]} USDC to X Layer`], ['To', evm], ['Circle takes', `at most ${fmt(maxFee, 6)} USDC`], ['SOL needed', `${fmt(rent, 9)} in the vault (comes back after 5 days)`], ['Also', burns]])
    return sent(await engine.bridge(keys, { domain: DOMAIN.xlayer, evm, amount, maxFee }, 'self'))
  }
  if (command === 'perps') {
    const [change, a, b] = args
    const now = await engine.perps(keys)
    if (!change) {
      say(`SOL price  $${fmt(now.price, 6)}\nVault USDC ${fmt(now.usdc, 6)}`)
      for (const p of [now.long, now.short]) say(p.size ? `${p.side}: size $${fmt(p.size, 6)}, entry $${fmt(p.price, 6)}, profit before fees $${fmt(profit(p, now.price), 6)}` : `${p.side}: none`)
      return
    }
    if (change === 'close') {
      if (a !== 'long' && a !== 'short') throw new Error('close "long" or "short"')
      await confirm([['Close', `SOL ${a} on Jupiter Perps`], ['Also', burns]])
      const r = await engine.perpClose(keys, { side: a }, 'self')
      sent(r)
      return say('Jupiter fills it a moment later. Check with "perps".')
    }
    if (change !== 'long' && change !== 'short') throw new Error('use "perps long <usdc> <leverage>", "perps short …" or "perps close …"')
    const collateral = toUnits(a, 6), lev = toUnits(b, 2), size = collateral * lev / 100n
    if (collateral < MIN_COLLATERAL) throw new Error('Jupiter needs at least 10 USDC')
    await confirm([['Open', `SOL ${change} on Jupiter Perps`], ['You put in', `${a} USDC`], ['Size', `$${fmt(size, 6)} (${b}x)`], ['SOL price', `$${fmt(now.price, 6)}`], ['Risk', 'you can lose all you put in'], ['Also', burns]])
    const r = await engine.perpOpen(keys, { side: change, collateral, size }, 'self')
    sent(r)
    return say('Jupiter fills it a moment later. Check with "perps".')
  }
  if (command === 'launch') {
    const o = flags(args)
    const form = { name: o.name, symbol: o.ticker }
    const bad = problem(form)
    if (bad) throw new Error(bad)
    const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extname(o.image || '').toLowerCase()]
    if (!type) throw new Error('--image needs a png, jpg or webp file')
    if (statSync(o.image).size > 1_000_000) throw new Error('the picture is larger than 1 MB')
    const h = await engine.holdings(vault)
    if (h.sol < LAUNCH_ROOM + 1_000_000n) throw new Error(`the vault needs at least ${fmt(LAUNCH_ROOM + 1_000_000n, 9)} SOL to launch`)
    await confirm([['Launch', `${o.name} (${o.ticker}) on Pump.fun, address ending in BLoX`], ['From', vault.authority], ['Creator fees', '80% your vault, 20% platform'], ['Costs', `up to ${fmt(LAUNCH_ROOM, 9)} SOL from the vault`], ['Public', 'the name, picture and links stay public for good'], ['Also', burns]])
    const files = env.BLOXVAULT_LAUNCH || LAUNCH_FILES
    const post = (path, body) => json(`${files}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const { uri } = await post('coin', { name: o.name, symbol: o.ticker, description: o.about, twitter: o.x, telegram: o.telegram, website: o.website, image: `data:${type};base64,${readFileSync(o.image).toString('base64')}` })
    const { seed } = await json(`${files}/mint`)   // the one-time key of a ready address ending in BLoX
    const done = await launch({ engine, keys, vault, feeProgram: config.feeProgram, guard: config.guard, solHeld: h.sol, coin: { ...form, uri }, seed: Uint8Array.from(Buffer.from(seed, 'base64')) })
    mkdirSync(home(), { recursive: true })
    writeFileSync(coinsFile, JSON.stringify([...coins(), { mint: done.mint, symbol: o.ticker }]))
    sent(done)
    say(`Coin: https://pump.fun/coin/${done.mint}`)
    return post('launched', { mint: done.mint, vault: vault.authority, uri }).catch(e => say(`(not added to the coin list yet: ${e.message})`))
  }
  if (command === 'close') {
    await confirm([['Close vault', vault.authority], ['Must be', 'empty (no SOL, no tokens, less than 69 BBLX)']])
    await engine.close(keys)
    return say('Closed. The rent went back to the setup address ("sweep" to take it).')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const t = terminal()
  run(process.argv.slice(2), { ask: t.ask }).then(() => t.done(), e => {
    console.error(`\n${e.message}`)
    if (e.need !== undefined) console.error(`Needed: ${fmt(e.need, 9)} SOL, there: ${fmt(e.have, 9)} SOL, at ${e.address}`)
    process.exitCode = 1; t.done()
  })
}
