// Billboard slots in BrainBlox World, paid in BBLX from a vault with one approval.
import { address, getAddressEncoder, getAddressDecoder, getProgramDerivedAddress } from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import { ataOf } from './vault3.mjs'

export const BBLX = address('FTm1bfhjFwbecFL5EeFXb5hU6Rj6jnV72szmAMWFpump')
export const SLOTS = 20
export const VIDEOTRONS = 5                      // slots 0 to 4 are the big screens; every slot can show a video
export const VIDEO_FEE = 100_000_000n            // 0.1 SOL, to the platform vault
/** The price of an empty slot. BBLX has 6 decimals. */
export const entryOf = slot => (slot === 0 ? 100_000n : slot < VIDEOTRONS ? 50_000n : 25_000n) * 1_000_000n
export const ORDER_BURN = 69n * 1_000_000n      // every vault order burns this on top
export const TEXT = { title: 32, description: 100, x: 15 }
const SYSTEM = address('11111111111111111111111111111111'), ATA = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
export const SEATS_PER_CLAIM = 8
export const CORE = address('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d')
const LEN = 85, SEAT = 45, utf8 = new TextEncoder(), enc = getAddressEncoder(), dec = getAddressDecoder()

export const boardAddress = async program => (await getProgramDerivedAddress({ programAddress: address(program), seeds: ['board'] }))[0]
const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b }
/** The seat of whoever took a slot the `take`th time. */
export const seatAddress = async (program, slot, take) => (await getProgramDerivedAddress({ programAddress: address(program), seeds: ['seat', new Uint8Array([slot]), u32(take)] }))[0]
export const collectionAddress = async program => (await getProgramDerivedAddress({ programAddress: address(program), seeds: ['collection'] }))[0]
/** The certificate of a slot: a Core asset held by whoever has the slot. */
export const certificateAddress = async (program, slot) => (await getProgramDerivedAddress({ programAddress: address(program), seeds: ['nft', new Uint8Array([slot])] }))[0]
const potOf = async (program, tokenProgram) => ataOf(await boardAddress(program), BBLX, tokenProgram)

/** What it costs to take a slot now. */
export const priceOf = slot => slot.paid ? slot.paid + slot.paid / 4n : entryOf(slot.slot)
/** What its owner gets when someone takes it over. */
export const backOf = paid => paid + paid / 25n * 3n

/** Check the form. Returns what is wrong, or ''. */
export function problem({ title, description = '', x = '' }) {
  if (!title) return 'Give your billboard a title.'
  if (utf8.encode(title).length > TEXT.title) return `The title is longer than ${TEXT.title} characters.`
  if (utf8.encode(description).length > TEXT.description) return `The description is longer than ${TEXT.description} characters.`
  if (x && !/^[A-Za-z0-9_]{1,15}$/.test(x)) return 'Write your X username without the @ or a link.'
  return ''
}

/** The 32 bytes that tie what a slot shows to the payment for it. */
export function contentHash({ image, video, title, description = '', x = '' }) {
  const text = utf8.encode(JSON.stringify([title, description, x]))
  const all = new Uint8Array(32 + text.length)
  all.set(sha256(image)); all.set(text, 32)
  if (video) return sha256(new Uint8Array([...all, ...sha256(video)]))
  return sha256(all)
}

/** All 20 slots, or null while the board does not exist. */
export async function board(chain, program) {
  const a = await chain.account(await boardAddress(program))
  if (!a || a.owner !== address(program)) return null
  const view = new DataView(a.data.buffer, a.data.byteOffset)
  return [...Array(SLOTS)].map((_, i) => {
    const at = i * LEN, paid = view.getBigUint64(at + 32, true)
    return { slot: i, owner: paid ? dec.decode(a.data.subarray(at, at + 32)) : null, paid, content: a.data.slice(at + 40, at + 72), takes: view.getUint32(at + 72, true), acc: view.getBigUint64(at + 76, true), video: a.data[at + 84] === 1 }
  })
}

export const createBoardInstruction = async (program, payer, tokenProgram) => ({ programAddress: address(program), data: new Uint8Array([0]), accounts: [
  { address: payer.address, role: 3, signer: payer }, { address: await boardAddress(program), role: 1 }, { address: SYSTEM, role: 0 },
  { address: BBLX, role: 0 }, { address: await potOf(program, tokenProgram), role: 1 }, { address: tokenProgram, role: 0 }, { address: ATA, role: 0 }, { address: await collectionAddress(program), role: 1 }, { address: CORE, role: 0 }] })

/** Make a slot's certificate ahead of its first rent; the board holds it. `payer` pays its rent. */
export const certifyInstruction = async (program, payer, slot) => ({ programAddress: address(program), data: new Uint8Array([3, slot]), accounts: [
  { address: await boardAddress(program), role: 0 }, { address: payer.address, role: 3, signer: payer }, { address: await certificateAddress(program, slot), role: 1 },
  { address: await collectionAddress(program), role: 1 }, { address: SYSTEM, role: 0 }, { address: CORE, role: 0 }] })

/** The program call that takes a slot. `previous` is the slot as read from the board. */
async function call({ program, owner, slot, most, content, previous, tokenProgram, platform, video = false }) {
  const from = await ataOf(owner, BBLX, tokenProgram), holder = previous?.owner || owner
  const to = holder === owner ? from : await ataOf(holder, BBLX, tokenProgram)
  const data = new Uint8Array(43)
  data[0] = 1; data[1] = slot; new DataView(data.buffer).setBigUint64(2, most, true); data.set(content, 10); data[42] = video ? 1 : 0
  const ro = a => ({ address: a, signer: false, writable: false }), rw = a => ({ address: a, signer: false, writable: true })
  return { data, from, accounts: [rw(await boardAddress(program)), { address: owner, signer: true, writable: true }, rw(BBLX), rw(from),
    ro(holder), rw(to), ro(tokenProgram), ro(ATA), ro(SYSTEM), rw(await potOf(program, tokenProgram)),
    rw(await seatAddress(program, slot, (previous?.takes || 0) + 1)),
    previous?.takes ? rw(await seatAddress(program, slot, previous.takes)) : ro(SYSTEM),
    rw(await certificateAddress(program, slot)), rw(await collectionAddress(program)), ro(CORE), rw(address(platform))] }
}

/** For a wallet that signs for itself. */
export async function takeInstruction({ signer, ...of }) {
  const c = await call(of)
  return { programAddress: address(of.program), data: c.data, accounts: c.accounts.map(a => ({
    address: a.address, role: (a.signer ? 2 : 0) | (a.writable ? 1 : 0), ...(a.signer && { signer }) })) }
}

/** Take a slot from the vault with one approval. Fails if the price moved since the board was read. */
export async function take({ engine, keys, vault, chain, program, guard, slot, content, solHeld, platform, video = false }) {
  const slots = await board(chain, program)
  if (!slots) throw new Error('Billboards are not open yet.')
  const previous = slots[slot]
  if (previous.owner === vault.authority) throw new Error('This billboard is already yours.')
  const tokenProgram = (await chain.account(BBLX)).owner
  const price = priceOf(previous)
  const fee = video ? VIDEO_FEE : 0n
  if (solHeld < fee + 10_000_000n) throw new Error(video ? 'The vault needs 0.11 SOL for a video billboard.' : 'The vault needs 0.01 SOL for this billboard.')
  const c = await call({ program, owner: vault.authority, slot, most: price, content, previous, tokenProgram, platform, video })
  const account = await chain.account(c.from)
  const held = account ? new DataView(account.data.buffer, account.data.byteOffset).getBigUint64(64, true) : 0n
  const left = held - price - ORDER_BURN
  if (left < 0n) throw new Error(`The vault needs ${(price + ORDER_BURN) / 1_000_000n} BBLX for this billboard.`)
  const action = { program: address(program), data: c.data, accounts: c.accounts, guard,
    floors: [{ account: c.from, atLeast: left }, { account: vault.authority, atLeast: solHeld - fee - 10_000_000n }] }
  const done = await engine.order(keys, action, { mode: 'self' })
  return { ...done, slot, price }
}

/** What `owner` can claim: one entry per slot they were taken over in, with the seats that have something waiting. */
export async function rewards(chain, program, owner) {
  const slots = await board(chain, program)
  if (!slots) return []
  const seats = []
  for (const s of slots) for (let take = 1; take < s.takes; take++) seats.push({ slot: s.slot, acc: s.acc, at: await seatAddress(program, s.slot, take) })
  const list = seats.map(s => s.at)
  const found = chain.accounts ? await chain.accounts(list) : await Promise.all(list.map(a => chain.account(a)))
  const out = new Map()
  found.forEach((a, i) => {
    if (!a || a.data.length !== SEAT || dec.decode(a.data.subarray(0, 32)) !== owner) return
    const due = seats[i].acc - new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(32, true)
    if (!due) return
    const r = out.get(seats[i].slot) || out.set(seats[i].slot, { slot: seats[i].slot, due: 0n, seats: [] }).get(seats[i].slot)
    r.seats.push({ address: seats[i].at, due }); r.due += due
  })
  return [...out.values()]
}

async function claimCall({ program, owner, seats, tokenProgram }) {
  const to = await ataOf(owner, BBLX, tokenProgram)
  const ro = a => ({ address: a, signer: false, writable: false }), rw = a => ({ address: a, signer: false, writable: true })
  return { data: new Uint8Array([2]), to, accounts: [ro(await boardAddress(program)), { address: owner, signer: true, writable: true }, ro(BBLX),
    rw(await potOf(program, tokenProgram)), rw(to), ro(tokenProgram), ro(ATA), ro(SYSTEM), ...seats.map(rw)] }
}

/** For a wallet that signs for itself. `seats` are seat addresses from `rewards`. */
export async function claimInstruction({ signer, ...of }) {
  const c = await claimCall({ ...of, owner: signer.address })
  return { programAddress: address(of.program), data: c.data, accounts: c.accounts.map(a => ({
    address: a.address, role: (a.signer ? 2 : 0) | (a.writable ? 1 : 0), ...(a.signer && { signer }) })) }
}

/** Claim one slot's share into the vault with one approval. Claims up to 8 seats at a time. */
export async function claim({ engine, keys, vault, chain, program, guard, slot, solHeld }) {
  const found = (await rewards(chain, program, vault.authority)).find(r => r.slot === slot)
  if (!found) throw new Error('Nothing to claim on this billboard.')
  const seats = found.seats.slice(0, SEATS_PER_CLAIM), due = seats.reduce((n, s) => n + s.due, 0n)
  const tokenProgram = (await chain.account(BBLX)).owner
  const c = await claimCall({ program, owner: vault.authority, seats: seats.map(s => s.address), tokenProgram })
  const account = await chain.account(c.to)
  const held = account ? new DataView(account.data.buffer, account.data.byteOffset).getBigUint64(64, true) : 0n
  if (held < ORDER_BURN) throw new Error('The vault needs 69 BBLX to send this order.')
  const action = { program: address(program), data: c.data, accounts: c.accounts, guard,
    floors: [{ account: c.to, atLeast: held + due - ORDER_BURN }, { account: vault.authority, atLeast: solHeld > 5_000_000n ? solHeld - 5_000_000n : 0n }] }
  const done = await engine.order(keys, action, { mode: 'self' })
  return { ...done, slot, due }
}
