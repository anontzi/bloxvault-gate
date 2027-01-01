// Logos and coin files for launches, kept on our own server (no IPFS). A coin's link on chain points here.
//   POST /coin        { name, symbol, description?, twitter?, telegram?, website?, image: "data:image/…;base64,…" }
//   POST /launched    { mint, vault, uri }  lists a coin, after `check` has found it on chain
//   GET  /coins       ?page=0&q=text&vault=address   the listed coins, newest first, 24 a page
//   GET  /f/<name>    the picture or the coin file
//   GET  /mint        a ready coin address ending in BLoX, with the one-time key that creates it
// Listed coins are kept in coins.jsonl. A mint written on its own line in hidden.txt is left out of the list.
// Files are named by the hash of their content, so an upload can never replace another one.
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { SUFFIX } from './mint-pool.mjs'

const MAX_IMAGE = 1_000_000, MAX_BODY = 1_400_000, PER_HOUR = 10, MAX_FILES = 20_000, PAGE = 24
const KINDS = { png: ['image/png', b => b.subarray(0, 4).toString('hex') === '89504e47'], jpg: ['image/jpeg', b => b.subarray(0, 3).toString('hex') === 'ffd8ff'], webp: ['image/webp', b => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'] }
const TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', json: 'application/json' }

/** `dir` keeps the files, `base` is the public address of this handler (https://…/launch). */
export function launchFiles({ dir, base, check, mints, caps, now = () => Date.now() }) {
  mkdirSync(dir, { recursive: true })
  const seen = new Map()   // address -> times of the last hour
  const index = join(dir, 'coins.jsonl'), lines = f => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []
  const listed = new Map(lines(index).map(l => JSON.parse(l)).map(c => [c.mint, c]))   // in the order they were listed
  async function list({ mint, vault, uri }) {
    const key = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
    if (!key.test(mint) || !key.test(vault) || typeof uri !== 'string' || !uri.startsWith(`${base}/f/`)) throw new Error('Not a coin from here.')
    if (!mint.endsWith(SUFFIX)) throw new Error(`Coins launched here end in ${SUFFIX}.`)
    if (listed.has(mint)) return listed.get(mint)
    const file = /\/f\/([0-9a-f]{32}\.json)$/.exec(uri)
    if (!file || !existsSync(join(dir, file[1]))) throw new Error('Not a coin from here.')
    if (!await check({ mint, vault, uri })) throw new Error('That coin is not on chain yet.')
    const { name, symbol, image, description } = JSON.parse(readFileSync(join(dir, file[1])))
    const coin = { mint, vault, name, symbol, image, description, at: now() }
    listed.set(mint, coin); appendFileSync(index, JSON.stringify(coin) + '\n')
    return coin
  }
  let mc
  function coins(params) {
    const q = (params.get('q') || '').trim().toLowerCase().slice(0, 44), vault = params.get('vault'), page = Math.max(0, Math.floor(Number(params.get('page'))) || 0)
    const hidden = new Set(lines(join(dir, 'hidden.txt')).map(l => l.trim()))
    const all = [...listed.values()].reverse().filter(c => c.mint.endsWith(SUFFIX) && !hidden.has(c.mint) && (!vault || c.vault === vault)
      && (!q || c.name.toLowerCase().includes(q) || c.symbol.toLowerCase().includes(q) || c.mint.toLowerCase() === q))
    return { coins: all.slice(page * PAGE, (page + 1) * PAGE).map(c => ({ ...c, ...mc?.(c.mint) })), bblx: mc?.bblx(), more: all.length > (page + 1) * PAGE }
  }
  const save = (bytes, ext) => {
    const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.${ext}`
    if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), bytes)
    return `${base}/f/${name}`
  }
  function coin(body) {
    const text = (v, max, what) => { if (v === undefined || v === '') return ''; if (typeof v !== 'string' || Buffer.byteLength(v) > max) throw new Error(`${what} is too long.`); return v.trim() }
    const name = text(body.name, 32, 'The name'), symbol = text(body.symbol, 10, 'The ticker')
    if (!name || !symbol) throw new Error('A coin needs a name and a ticker.')
    const found = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.image || '')
    if (!found) throw new Error('Use a PNG, JPG or WebP picture.')
    const ext = found[1] === 'jpeg' ? 'jpg' : found[1], picture = Buffer.from(found[2], 'base64')
    if (picture.length > MAX_IMAGE) throw new Error('The picture is larger than 1 MB.')
    if (!KINDS[ext][1](picture)) throw new Error('That file is not the picture it says it is.')
    const links = Object.fromEntries(['twitter', 'telegram', 'website'].map(k => [k, text(body[k], 200, 'A link')]).filter(([, v]) => v))
    if (Object.values(links).some(v => !/^https:\/\/\S+$/.test(v))) throw new Error('Links start with https://')
    const image = save(picture, ext)
    const about = { name, symbol, description: text(body.description, 500, 'The description'), image, showName: true, ...links }
    return { uri: save(Buffer.from(JSON.stringify(about)), 'json'), image }
  }

  mc = caps?.(() => [...listed.keys()].filter(m => m.endsWith(SUFFIX)))

  /** Handles a request whose path starts at `path`; returns false when it is not one of ours. */
  return function handle(req, res, path, ip = req.socket.remoteAddress) {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'x-content-type-options': 'nosniff' }); res.end(body) }
    const json = (code, body) => send(code, 'application/json', JSON.stringify(body))
    const file = /^\/f\/([0-9a-f]{32}\.(png|jpg|webp|json))$/.exec(path)
    if (file && req.method === 'GET') { const f = join(dir, file[1]); existsSync(f) ? send(200, TYPES[file[2]], readFileSync(f)) : json(404, { error: 'not found' }); return true }
    const [route, query] = path.split('?')
    if (route === '/coins' && req.method === 'GET') { json(200, coins(new URLSearchParams(query))); return true }
    if (route === '/mint' && req.method === 'GET') {
      const who = route + ip, recent = (seen.get(who) || []).filter(t => now() - t < 3_600_000)
      if (recent.length >= PER_HOUR) { json(429, { error: 'Too many launches. Try again in an hour.' }); return true }
      const key = mints?.take()
      if (!key) { json(503, { error: 'Coin addresses are still being prepared. Try again in a few minutes.' }); return true }
      seen.set(who, [...recent, now()]); json(200, key); return true
    }
    if (route !== '/coin' && route !== '/launched') return false
    if (req.method === 'OPTIONS') { send(204, 'text/plain', ''); return true }
    if (req.method !== 'POST') return false
    const who = route + ip, recent = (seen.get(who) || []).filter(t => now() - t < 3_600_000)
    if (recent.length >= (route === '/coin' ? PER_HOUR : PER_HOUR * 6)) { json(429, { error: 'Too many uploads. Try again in an hour.' }); return true }
    if (route === '/coin' && readdirSync(dir).length >= MAX_FILES) { json(503, { error: 'Uploads are full for now.' }); return true }
    seen.set(who, [...recent, now()])
    const parts = []; let size = 0
    req.on('data', d => { size += d.length; if (size <= MAX_BODY) parts.push(d) })
    req.on('end', async () => {
      if (size > MAX_BODY) return json(413, { error: 'The picture is larger than 1 MB.' })
      try { const body = JSON.parse(Buffer.concat(parts)); json(200, route === '/coin' ? coin(body) : await list(body)) }
      catch (e) { json(400, { error: e instanceof SyntaxError ? 'Not a valid request.' : e.message }) }
    })
    return true
  }
}
