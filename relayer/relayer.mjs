// BloxVault Gate relayer. Anyone can run one. It pays Solana's fee for an order and is paid the fee signed in it.
// It never holds anyone's funds and can not change an order: see relayer/core.mjs for exactly what it signs.
//
//   RPC_URL=<rpc> LEAN_ID=<id> EXECUTOR_ID=<id> SCRATCH=<account> RELAYER_KEY=relayer.json node relayer/relayer.mjs
//
// Env: RELAYER_KEY (path to a 64-byte keypair JSON) or RELAYER_KEY_JSON (the JSON array as text); PORT (8788);
//      MIN_FEE (lamports an order must pay above the relayer's cost, default 100000); JUPITER_API_KEY (optional).
//      Yard: YARD_WATCH=0 turns it off. To watch it set GUARD_ID, BURN_MINT and NETWORK (mainnet or devnet);
//      WAIT (seconds before taking a posted order, default 30); YARD_URL (the Edgenet RPC).
//      X Layer yard: set EVM_RUNNER_KEY (0x + 64 hex, an address holding a little OKB) to also run posted EVM orders.
//      EVM_RPC_URL, EVM_FACTORY, EVM_CHAIN_ID (196) and EVM_WAIT (seconds, default 5) have X Layer defaults.
//      SCRATCH is a 14,584-byte account owned by the gate program; one serves every vault.
// HTTP: GET /health · POST /tx {tx} (base64 v1 transaction, see sdk/client.mjs) · POST /rpc (reads and your own
//       signed transaction) · GET /quote (Jupiter's build answer).
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createSolanaRpc, createKeyPairSignerFromBytes, getTransactionDecoder, getSignatureFromTransaction, getBase64Encoder } from '@solana/kit'
import { makeRelayer, Refused } from './core.mjs'
import { makeWatcher } from './watch.mjs'
import { edgenetYard, EDGENET } from '../sdk/yard.mjs'
import { launchFiles } from './launch-files.mjs'
import { billboardFiles } from './billboard-files.mjs'
import { board, rewards as billboardRewards } from '../sdk/billboard.mjs'
import { mintPool } from './mint-pool.mjs'
import { marketCaps } from './market-cap.mjs'
import { join } from 'node:path'
import { isLaunched } from '../sdk/launch.mjs'

const env = process.env
const need = k => env[k] || (console.error(`set ${k}`), process.exit(1))
const rpcUrl = need('RPC_URL'), lean = need('LEAN_ID'), executor = need('EXECUTOR_ID'), scratch = need('SCRATCH')
const keyJson = env.RELAYER_KEY_JSON || readFileSync(need('RELAYER_KEY'), 'utf8')
const signer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(keyJson)))
const rpc = createSolanaRpc(rpcUrl)
const PORT = Number(env.PORT || 8788), MIN_FEE = BigInt(env.MIN_FEE || 100_000)
const json = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x)

const chain = {
  async account(a) {
    const { value } = await rpc.getAccountInfo(a, { encoding: 'base64' }).send()
    return value && { data: new Uint8Array(Buffer.from(value.data[0], 'base64')), owner: value.owner, lamports: value.lamports }
  },
  rent: size => rpc.getMinimumBalanceForRentExemption(BigInt(size)).send(),
  slot: () => rpc.getSlot({ commitment: 'confirmed' }).send(),
  blockhash: async () => (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value,
  async simulate(wire) {
    const { value } = await rpc.simulateTransaction(wire, { encoding: 'base64', sigVerify: true }).send()
    return value.err ? { ok: false, why: `${json(value.err)}\n${(value.logs || []).slice(-6).join('\n')}` } : { ok: true }
  },
  async send(wire) {
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(wire)))
    await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send()
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 1000))
      const { value: [st] } = await rpc.getSignatureStatuses([signature]).send()
      if (st?.err) throw new Error(`sent but failed: ${json(st.err)}`)
      if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return { signature }
    }
    return { signature, pending: true }
  },
}
const relayer = makeRelayer({ chain, signer, lean, executor, minFee: MIN_FEE })

// X Layer: the same yard posts, carried out on the EVM side. The order's signed fee (paid from that vault in OKB) has to
// cover the gas, so the runner's own balance only has to tide it over.
if (env.EVM_RUNNER_KEY) {
  try {
    const { createPublicClient, createWalletClient, http: transport, defineChain } = await import('viem')
    const { privateKeyToAccount } = await import('viem/accounts')
    const { makeEvmWatcher } = await import('../evm/watch.mjs')
    const url = env.EVM_RPC_URL || 'https://rpc.xlayer.tech', id = Number(env.EVM_CHAIN_ID || 196)
    const evm = defineChain({ id, name: `chain ${id}`, nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [url] } } })
    const account = privateKeyToAccount(env.EVM_RUNNER_KEY.trim())
    const pass = makeEvmWatcher({ yard: edgenetYard({ url: env.YARD_URL || EDGENET }), factory: env.EVM_FACTORY || '0x9aCE96C187bE1d4146fEd83047168b57339dd0ba', wait: Number(env.EVM_WAIT || 5),
      pub: createPublicClient({ chain: evm, transport: transport() }), wallet: createWalletClient({ account, chain: evm, transport: transport() }) })
    console.log(`EVM yard runner ${account.address} on chain ${id}`)
    const loop = () => pass().catch(e => console.error('evm yard watch:', e.shortMessage || e.message)).finally(() => setTimeout(loop, 5000))
    loop()
  } catch { console.error('EVM yard runner not started: check EVM_RUNNER_KEY') }   // never print the key; Solana keeps running
}

// The Metaplex Core NFTs an address owns, for the game's My Vault panel. Only the name and metadata link are read
// from chain; the browser fetches the metadata itself, so this server never opens a link that a stranger chose.
const CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'
const nftCache = new Map()
async function coreAssets(owner, rpcUrl) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner || '')) throw new Refused('that is not an address')
  const hit = nftCache.get(owner)
  if (hit && Date.now() - hit.at < 30_000) return hit.list
  const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getProgramAccounts',
    params: [CORE, { encoding: 'base64', filters: [{ memcmp: { offset: 0, bytes: '2' } }, { memcmp: { offset: 1, bytes: owner } }] }] }) })
  const j = await r.json()
  if (j.error) throw new Error('the RPC could not list NFTs')
  const list = j.result.slice(0, 60).flatMap(a => {
    try {
      const d = Buffer.from(a.account.data[0], 'base64')
      let at = 33; at += d[at] === 0 ? 1 : 33                                  // update authority
      const text = () => { const n = d.readUInt32LE(at); at += 4; const t = d.toString('utf8', at, at + n); at += n; return t }
      return [{ asset: a.pubkey, name: text().slice(0, 64), uri: text().slice(0, 300) }]
    } catch { return [] }
  })
  if (nftCache.size > 500) nftCache.clear()
  nftCache.set(owner, { at: Date.now(), list })
  return list
}

const RPC_METHODS = new Set(['getAccountInfo', 'getMultipleAccounts', 'getBalance', 'getMinimumBalanceForRentExemption', 'getTokenSupply', 'getTokenAccountsByOwner',
  'getTokenAccountBalance', 'getSignaturesForAddress', 'getTransaction', 'getLatestBlockhash', 'getSlot', 'getSignatureStatuses', 'simulateTransaction', 'sendTransaction'])
const QUOTE_KEYS = ['inputMint', 'outputMint', 'amount', 'taker', 'slippageBps', 'maxAccounts', 'wrapAndUnwrapSol', 'transactionVersion', 'destinationTokenAccount', 'dexes']

async function usd(mint) {
  const r = await fetch(`https://api.jup.ag/price/v3?ids=${mint}`, env.JUPITER_API_KEY ? { headers: { 'x-api-key': env.JUPITER_API_KEY } } : {})
  const price = (await r.json())?.[mint]?.usdPrice
  if (!price) throw new Error(`no price for ${mint}`)
  return price
}

// Logos, coin files and the coin list for launches, only when all three are set. LAUNCH_BASE is the public address ending in /launch.
const files = env.LAUNCH_DIR && env.LAUNCH_BASE && env.LAUNCH_FEE_PROGRAM
  ? launchFiles({ dir: env.LAUNCH_DIR, base: env.LAUNCH_BASE,
      caps: coins => marketCaps({ chain, coins, usd, file: join(env.LAUNCH_DIR, 'peaks.json'), log: m => console.log(m) }),
      mints: mintPool({ dir: join(env.LAUNCH_DIR, 'mints'), size: Number(env.MINT_POOL) || 50, threads: Number(env.MINT_THREADS) || 2, log: m => console.log(m) }), check: coin => isLaunched(chain, { ...coin, feeProgram: env.LAUNCH_FEE_PROGRAM }) }) : null

// One transaction at a time, so two orders of one vault never race.
let queue = Promise.resolve()
const serial = fn => (queue = queue.then(fn, fn))

if (env.YARD_WATCH !== '0') {
  const pass = makeWatcher({ yard: edgenetYard({ url: env.YARD_URL || EDGENET }), relayer: { relay: wire => serial(() => relayer.relay(wire)) }, chain, signer,
    network: env.NETWORK || 'mainnet', lean, executor, guard: need('GUARD_ID'), burnMint: need('BURN_MINT'), wait: Number(env.WAIT || 30) })
  const loop = () => pass().catch(e => console.error('yard watch:', e.message)).finally(() => setTimeout(loop, 5000))
  loop()
}

// Billboards, only when all three are set. BILLBOARD_BASE is the public address of this relayer.
const boards = env.BILLBOARD_DIR && env.BILLBOARD_BASE && env.BILLBOARD_PROGRAM
  ? billboardFiles({ dir: env.BILLBOARD_DIR, base: env.BILLBOARD_BASE, board: () => board(chain, env.BILLBOARD_PROGRAM), rewards: owner => billboardRewards(chain, env.BILLBOARD_PROGRAM, owner) }) : null

http.createServer(async (req, res) => {
  if (boards && boards(req, res, req.url, String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim())) return
  if (files && req.url.startsWith('/launch/') && files(req, res, req.url.slice(7), String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim())) return
  const reply = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': req.headers['access-control-request-headers'] || 'content-type', 'access-control-max-age': '600' })
    res.end(json(body))
  }
  if (req.method === 'OPTIONS') return reply(204, {})
  try {
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname === '/health') return reply(200, { relayer: signer.address, lean, executor, scratch, minFee: MIN_FEE })
    if (req.method === 'GET' && url.pathname === '/quote') {
      const q = new URLSearchParams()
      for (const k of QUOTE_KEYS) if (url.searchParams.get(k) != null) q.set(k, url.searchParams.get(k))
      const r = await fetch(`https://api.jup.ag/swap/v2/build?${q}`, env.JUPITER_API_KEY ? { headers: { 'x-api-key': env.JUPITER_API_KEY } } : {})
      const j = await r.json().catch(() => ({}))
      if (!r.ok || !j.swapInstruction) throw new Refused(j.error || j.message || 'Jupiter has no route for this right now')
      return reply(200, j)
    }
    if (req.method === 'GET' && url.pathname === '/nfts') return reply(200, { nfts: await coreAssets(url.searchParams.get('owner'), rpcUrl) })
    if (req.method !== 'POST') return reply(404, { error: 'not found' })
    let raw = ''
    for await (const c of req) { raw += c; if (raw.length > 16_384) throw new Refused('request too large') }
    const body = JSON.parse(raw || '{}')
    if (url.pathname === '/tx') return reply(200, await serial(() => relayer.relay(String(body.tx || ''))))
    if (url.pathname === '/rpc') {
      if (!body || Array.isArray(body) || !RPC_METHODS.has(body.method)) throw new Refused('that RPC method is not offered here')
      const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, method: body.method, params: body.params ?? [] }) })
      return reply(200, await r.json())
    }
    return reply(404, { error: 'not found' })
  } catch (e) {
    reply(e instanceof Refused || e instanceof SyntaxError ? 400 : 500, { error: e.message })
  }
}).listen(PORT, () => console.log(`BloxVault Gate relayer ${signer.address} on :${PORT}`))
