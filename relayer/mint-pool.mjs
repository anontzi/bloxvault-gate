// Coin addresses for launches. Every coin launched here ends in "BLoX", exactly in that case. Finding such an address
// takes millions of tries, so they are made ahead of time and kept in `dir`. A key only creates its coin: Pump keeps
// the mint authority, so it controls nothing after the launch.
import { Worker, isMainThread, parentPort } from 'node:worker_threads'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const SUFFIX = 'BLoX'
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const MOD = 58 ** SUFFIX.length, TARGET = [...SUFFIX].reduce((n, c) => n * 58 + ALPHABET.indexOf(c), 0)

export function base58(bytes) {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex')), out = ''
  for (; n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out
  for (let i = 0; bytes[i] === 0; i++) out = '1' + out
  return out
}
const ends = key => { let r = 0; for (const b of key) r = (r * 256 + b) % MOD; return r === TARGET }

/** Try `tries` new keys; the ones whose address ends right. */
export function grind(tries) {
  const found = [], encoding = { publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'der' } }
  for (let i = 0; i < tries; i++) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', encoding)
    const address = publicKey.subarray(-32)
    if (ends(address)) found.push({ mint: base58(address), seed: privateKey.subarray(-32).toString('base64') })
  }
  return found
}

/** Keeps up to `size` addresses ready in `dir`, searching on `threads` background threads while it has fewer. */
export function mintPool({ dir, size = 50, threads = 1, log = () => {} }) {
  mkdirSync(dir, { recursive: true })
  const ready = () => readdirSync(dir).filter(f => f.endsWith(`${SUFFIX}.json`))
  const workers = new Set()
  function fill() {
    while (workers.size < threads && ready().length < size) {
      const worker = new Worker(new URL(import.meta.url))
      workers.add(worker)
      worker.on('message', key => {
        writeFileSync(join(dir, `${key.mint}.json`), JSON.stringify(key), { mode: 0o600 })
        log(`coin address ready (${ready().length}/${size})`)
        if (ready().length >= size) { workers.delete(worker); worker.terminate() }
      })
      worker.on('error', e => { workers.delete(worker); log(`address search stopped: ${e.message}`) })
    }
  }
  fill()
  return {
    count: () => ready().length,
    /** Hands out one address for good: it is never given twice. Null when none is ready. */
    take() {
      const name = ready()[0]
      if (!name) return null
      const key = JSON.parse(readFileSync(join(dir, name)))
      rmSync(join(dir, name))
      fill()
      return key
    },
    stop: () => { for (const w of workers) w.terminate(); workers.clear() },
  }
}

if (!isMainThread) for (;;) for (const key of grind(1000)) parentPort.postMessage(key)
