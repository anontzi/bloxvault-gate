// The certificate of each slot: metadata and picture. The asset on chain points here, so the picture follows the slot:
// the banner of whoever holds it is put into the certificate's board. A hidden or missing banner shows the plain one.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'

const art = name => new URL(`./nft/${name}`, import.meta.url).pathname
const KIND = slot => (slot === 0 ? 'Main videotron' : slot < 5 ? 'Videotron' : 'Banner')
const ABOUT = 'It moves to the new owner when the slot is taken over.'

export function nftRoutes({ dir, base, slots }) {
  const holes = JSON.parse(readFileSync(art('holes.json'))), made = new Map()

  async function picture(i) {
    const s = (await slots()).slots[i], file = s?.picture && join(dir, s.picture)
    if (!file || !existsSync(file)) return readFileSync(art(`${i + 1}.png`))
    const key = `${i}:${s.picture}`
    if (!made.has(key)) {
      const { x, y, w, h } = holes[i]
      const banner = await sharp(file, { limitInputPixels: 20_000_000 }).resize(w, h, { fit: 'cover' }).png().toBuffer()
      if (made.size > 100) made.clear()
      made.set(key, await sharp(art(`${i + 1}.png`)).composite([{ input: banner, left: x, top: y }]).png().toBuffer())
    }
    return made.get(key)
  }

  return function handle(path, { json, send }) {
    const m = /^\/billboard\/nft\/(collection|[1-9]|1[0-9]|20)\.(json|png)$/.exec(path)
    if (!m) return false
    const [, which, ext] = m, fail = () => json(502, { error: 'Could not make the certificate. Try again.' })
    if (which === 'collection') {
      if (ext === 'png') send(200, 'image/png', readFileSync(art('collection.png')))
      else json(200, { name: 'BrainBlox Billboards', description: 'The 20 billboard slots of BrainBlox World, one certificate each.', image: `${base}/billboard/nft/collection.png`, external_url: 'https://brainblox.world' })
      return true
    }
    const i = Number(which) - 1
    if (ext === 'png') picture(i).then(png => send(200, 'image/png', png), fail)
    else slots().then(got => {
      const s = got.slots[i], version = s?.picture ? s.picture.slice(0, 8) : 'empty'
      json(200, {
        name: `BrainBlox Billboard #${i + 1}`,
        description: `Certificate of ownership for billboard slot #${i + 1} in BrainBlox World. ${ABOUT}`,
        image: `${base}/billboard/nft/${i + 1}.png?v=${version}`,
        external_url: 'https://brainblox.world',
        attributes: [{ trait_type: 'Slot', value: i + 1 }, { trait_type: 'Type', value: KIND(i) }, { trait_type: 'World', value: 'BrainBlox World' }],
      })
    }, fail)
    return true
  }
}
