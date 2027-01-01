// What the billboard slots show. Who owns a slot is read from the chain; this server only keeps the pictures and text.
//   POST /billboard    { title, description?, x?, image: "data:image/…;base64,…" }  -> { content }  (before paying)
//   GET  /billboards   the 20 slots: owner, price and, once the payment is on chain, what they show
//   GET  /billboard/f/<name>
//   GET  /billboard/rewards?owner=      BBLX waiting for a former owner, per slot
//   GET  /billboard/nft/<n>.json|.png   what the certificate of slot n shows (also collection.json|.png)
// Any slot may add an MP4. It is shown only when the payment on chain paid the video fee.
// An upload is named by the hash that the payment writes into the slot, so only the payer decides what a slot shows.
// A hash written on its own line in hidden.txt is not shown.
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { contentHash, problem, priceOf } from '../sdk/billboard.mjs'
import { nftRoutes } from './billboard-nft.mjs'

const MAX_IMAGE = 1_000_000, MAX_VIDEO = 3_000_000, MAX_BODY = 5_600_000, PER_HOUR = 10, MAX_FILES = 20_000, FRESH = 10_000
const KINDS = { mp4: ['video/mp4', b => b.subarray(4, 8).toString() === 'ftyp'], png: ['image/png', b => b.subarray(0, 4).toString('hex') === '89504e47'], jpg: ['image/jpeg', b => b.subarray(0, 3).toString('hex') === 'ffd8ff'] }

/** `dir` keeps the uploads, `base` is the public address of this relayer, `board()` reads the slots from the chain. */
export function billboardFiles({ dir, base, board, rewards, now = () => Date.now() }) {
  mkdirSync(dir, { recursive: true })
  const seen = new Map(), read = f => existsSync(f) ? readFileSync(f, 'utf8') : ''
  let cache, at = 0

  function keep(body) {
    const text = v => typeof v === 'string' ? v.trim() : ''
    const about = { title: text(body.title), description: text(body.description), x: text(body.x) }
    const bad = problem(about)
    if (bad) throw new Error(bad)
    const found = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.image || '')
    if (!found) throw new Error('Use a PNG or JPG banner.')
    const ext = found[1] === 'jpeg' ? 'jpg' : 'png', image = Buffer.from(found[2], 'base64')
    if (image.length > MAX_IMAGE) throw new Error('The banner is larger than 1 MB.')
    if (!KINDS[ext][1](image)) throw new Error('That file is not the picture it says it is.')
    let video, clip
    if (body.video) {
      const got = /^data:video\/mp4;base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.video)
      if (!got) throw new Error('Use an MP4 video.')
      video = Buffer.from(got[1], 'base64')
      if (video.length > MAX_VIDEO) throw new Error('The video is larger than 3 MB.')
      if (!KINDS.mp4[1](video)) throw new Error('That file is not an MP4 video.')
      clip = `${createHash('sha256').update(video).digest('hex').slice(0, 32)}.mp4`
    }
    const content = Buffer.from(contentHash({ image, video, ...about })).toString('hex')
    const picture = `${createHash('sha256').update(image).digest('hex').slice(0, 32)}.${ext}`
    if (!existsSync(join(dir, picture))) writeFileSync(join(dir, picture), image)
    if (clip && !existsSync(join(dir, clip))) writeFileSync(join(dir, clip), video)
    writeFileSync(join(dir, `${content}.json`), JSON.stringify({ ...about, picture, ...(clip && { clip }) }))
    return { content }
  }

  async function slots() {
    if (!cache || now() - at > FRESH) { cache = await board(); at = now() }
    if (!cache) return { open: false, slots: [] }
    const hidden = new Set(read(join(dir, 'hidden.txt')).split('\n').map(l => l.trim()))
    return { open: true, slots: cache.map(s => {
      const content = Buffer.from(s.content).toString('hex'), file = join(dir, `${content}.json`)
      const out = { slot: s.slot, owner: s.owner, paid: String(s.paid), price: String(priceOf(s)), takes: s.takes }
      if (!s.owner || hidden.has(content) || !existsSync(file)) return out
      const { picture, clip, ...about } = JSON.parse(readFileSync(file))
      return { ...out, ...about, image: `${base}/billboard/f/${picture}`, picture,
        ...(clip && s.video && { video: `${base}/billboard/f/${clip}` }) }
    }) }
  }

  const nft = nftRoutes({ dir, base, slots })

  /** Returns false when the request is not one of ours. */
  return function handle(req, res, url, ip = req.socket.remoteAddress) {
    const [path] = url.split('?')
    if (!path.startsWith('/billboard')) return false
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'x-content-type-options': 'nosniff' }); res.end(body) }
    const json = (code, body) => send(code, 'application/json', JSON.stringify(body))
    const file = /^\/billboard\/f\/([0-9a-f]{32}\.(png|jpg|mp4))$/.exec(path)
    if (file && req.method === 'GET') {
      const f = join(dir, file[1])
      if (!existsSync(f)) { json(404, { error: 'not found' }); return true }
      const all = readFileSync(f), range = /^bytes=(\d+)-(\d*)$/.exec(req.headers?.range || '')
      // phones ask for a video in parts
      if (range && +range[1] < all.length) {
        const from = +range[1], to = Math.min(range[2] ? +range[2] : all.length - 1, all.length - 1)
        res.writeHead(206, { 'content-type': KINDS[file[2]][0], 'content-range': `bytes ${from}-${to}/${all.length}`, 'accept-ranges': 'bytes', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' })
        res.end(all.subarray(from, to + 1))
      } else send(200, KINDS[file[2]][0], all)
      return true
    }
    if (nft(path, { json, send })) return true
    if (path === '/billboard/rewards' && req.method === 'GET' && rewards) {
      const owner = new URL(url, 'http://x').searchParams.get('owner') || ''
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) { json(400, { error: 'Not an address.' }); return true }
      rewards(owner).then(found => json(200, { rewards: found.map(r => ({ slot: r.slot, due: String(r.due) })) }), () => json(502, { error: 'Could not read the rewards. Try again.' }))
      return true
    }
    if (path === '/billboards' && req.method === 'GET') { slots().then(s => json(200, s), () => json(502, { error: 'Could not read the billboards. Try again.' })); return true }
    if (path !== '/billboard') return false
    if (req.method === 'OPTIONS') { send(204, 'text/plain', ''); return true }
    if (req.method !== 'POST') return false
    const recent = (seen.get(ip) || []).filter(t => now() - t < 3_600_000)
    if (recent.length >= PER_HOUR) { json(429, { error: 'Too many uploads. Try again in an hour.' }); return true }
    if (readdirSync(dir).length >= MAX_FILES) { json(503, { error: 'Uploads are full for now.' }); return true }
    seen.set(ip, [...recent, now()])
    const parts = []; let size = 0
    req.on('data', d => { size += d.length; if (size <= MAX_BODY) parts.push(d) })
    req.on('end', () => {
      if (size > MAX_BODY) return json(413, { error: 'The upload is too large.' })
      try { json(200, keep(JSON.parse(Buffer.concat(parts)))) }
      catch (e) { json(400, { error: e instanceof SyntaxError ? 'Not a valid request.' : e.message }) }
    })
    return true
  }
}
