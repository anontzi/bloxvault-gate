// Local LiteSVM test of the ML-DSA multisig.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { LiteSVM, FailedTransactionMetadata } from 'litesvm'
import {
  generateKeyPairSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, signTransactionMessageWithSigners, pipe, lamports,
  getAddressEncoder, getBase64EncodedWireTransaction, AccountRole,
} from '@solana/kit'
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { shake256 } from '@noble/hashes/sha3.js'

const SIZE_KEY = 20664, SIZE_MS = 320, SCRATCH = 14584, NETWORK = 1n
const enc = getAddressEncoder()
const u64 = v => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return b }
const concat = p => Uint8Array.from(p.flatMap(x => [...x]))
const rw = a => ({ address: a, role: AccountRole.WRITABLE })
const ro = a => ({ address: a, role: AccountRole.READONLY })
const signs = s => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })
let svm, program, payer, scratch, size
const keys = [], ms = []

async function send(ix) {
  const tx = await signTransactionMessageWithSigners(pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(payer, m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }, m),
    m => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 4_000_000 }, m),
    m => appendTransactionMessageInstructions([ix], m)))
  size = Buffer.from(getBase64EncodedWireTransaction(tx), 'base64').length
  const r = svm.sendTransaction(tx)
  svm.expireBlockhash()
  if (r instanceof FailedTransactionMetadata) return { ok: false, err: String(r.err()), logs: r.meta().logs().join('\n') }
  return { ok: true, cu: Number(r.computeUnitsConsumed()) }
}
const ok = async ix => { const r = await send(ix); assert.ok(r.ok, r.err + '\n' + r.logs); return r }
const refused = async (ix, what) => {
  const before = [data(ms[0].address).join(), bal(ms[0].address)]
  assert.equal((await send(ix)).ok, false, what + ' was accepted')
  assert.deepEqual([data(ms[0].address).join(), bal(ms[0].address)], before, what + ' changed something')
}
const data = a => Uint8Array.from(svm.getAccount(a).data)
const bal = a => svm.getBalance(a) ?? 0n
const word = (a, off) => new DataView(data(a).buffer).getBigUint64(off, true)
const blank = async (space, fill = 0) => {
  const s = await generateKeyPairSigner()
  svm.setAccount({ address: s.address, data: new Uint8Array(space).fill(fill), executable: false, lamports: svm.minimumBalanceForRentExemption(BigInt(space)), programAddress: program, space: BigInt(space) })
  return s
}

async function memberKey(seed) {
  const account = await blank(SIZE_KEY), kp = ml_dsa44.keygen(new Uint8Array(32).fill(seed))
  await ok({ programAddress: program, data: concat([u64(NETWORK), kp.publicKey]), accounts: [signs(account), ro(scratch)] })
  for (let i = 0; i < 21; i++) await ok({ programAddress: program, data: new Uint8Array(0), accounts: [rw(account.address), rw(scratch)] })
  return { address: account.address, secretKey: kp.secretKey }
}
const createIx = (msig, members, threshold = 2) => ({ programAddress: program, data: concat([u64(threshold), u64(NETWORK)]), accounts: [signs(msig), ...members.map(m => ro(m.address))] })

/** A member's approval of "send `amount` from `msig` to `dest`". */
function approveIx(msig, i, amount, dest, { expiry = 1000n, key = keys[i], seq, nonce, signed = {} } = {}) {
  const s = { amount, dest, ...signed }
  const msg = concat([new TextEncoder().encode('bxmsgn01'), u64(NETWORK), enc.encode(program), enc.encode(msig),
    u64(nonce ?? word(msig, 24)), u64(seq ?? word(msig, 128 + 64 * i)), u64(expiry), u64(s.amount), enc.encode(s.dest)])
  const signature = ml_dsa44.sign(shake256(msg, { dkLen: 32 }), key.secretKey)
  return { programAddress: program, data: concat([u64(expiry), u64(amount), enc.encode(dest), signature]), accounts: [rw(msig), ro(keys[i].address), rw(scratch)] }
}
const executeIx = (msig, amount, dest) => ({ programAddress: program, data: u64(amount), accounts: [rw(msig), rw(dest)] })

before(async () => {
  svm = new LiteSVM()
  program = (await generateKeyPairSigner()).address
  svm.addProgramFromFile(program, new URL('build/multisig.so', import.meta.url).pathname)
  payer = await generateKeyPairSigner()
  svm.airdrop(payer.address, lamports(100_000_000_000n))
  svm.warpToSlot(10n)
  scratch = (await blank(SCRATCH, 255)).address
  for (const seed of [1, 2, 3]) keys.push(await memberKey(seed))
  for (let i = 0; i < 2; i++) ms.push(await blank(SIZE_MS))
})

test('a key can not be listed twice', async () => {
  const msig = await blank(SIZE_MS)
  assert.equal((await send(createIx(msig, [keys[0], keys[0], keys[1]]))).ok, false)
  const twin = await memberKey(1) // another account, same public key
  assert.equal((await send(createIx(msig, [keys[0], twin, keys[1]]))).ok, false)
  assert.equal((await send(createIx(msig, keys, 1))).ok, false)
})

test('2 of 3 moves the funds, 1 of 3 does not', async () => {
  const [msig, other] = [ms[0].address, ms[1].address]
  await ok(createIx(ms[0], keys)); await ok(createIx(ms[1], keys))
  svm.airdrop(msig, lamports(1_000_000_000n)); svm.airdrop(other, lamports(1_000_000_000n))
  const dest = (await generateKeyPairSigner()).address, thief = (await generateKeyPairSigner()).address
  const amount = 300_000_000n
  await refused(executeIx(msig, amount, dest), 'no approval')
  const first = approveIx(msig, 0, amount, dest)
  const a = await ok(first)
  console.log(`approve: ${a.cu} CU, ${size} bytes`)
  await refused(executeIx(msig, amount, dest), 'one approval')
  await refused(first, 'the same approval again')
  await refused(approveIx(msig, 1, amount, dest, { key: keys[2] }), 'the wrong key')
  await refused(approveIx(msig, 1, amount, dest, { signed: { dest: thief } }), 'a changed destination')
  await refused(approveIx(msig, 1, amount, dest, { signed: { amount: 1n } }), 'a changed amount')
  await refused(approveIx(msig, 1, amount, dest, { expiry: 5n }), 'an expired approval')
  await ok(approveIx(msig, 1, amount, dest))
  await refused(executeIx(msig, amount, thief), 'another destination')
  await refused(executeIx(msig, amount + 1n, dest), 'another amount')
  await ok(executeIx(msig, amount, dest))
  assert.equal(bal(dest), amount)
  await refused(executeIx(msig, amount, dest), 'a second run')
  assert.equal(bal(other), svm.minimumBalanceForRentExemption(BigInt(SIZE_MS)) + 1_000_000_000n)
  await refused(executeIx(msig, bal(msig), dest), 'emptying the account')
})

test('an approval does not carry to another multisig', async () => {
  const [msig, other] = [ms[0].address, ms[1].address], dest = (await generateKeyPairSigner()).address
  const forOther = approveIx(other, 0, 1_000_000n, dest)
  await refused({ ...forOther, accounts: [rw(msig), forOther.accounts[1], forOther.accounts[2]] }, 'an approval for another multisig')
})

test('a member can take back an approval, and expiry is checked at execute', async () => {
  const msig = ms[0].address, dest = (await generateKeyPairSigner()).address, amount = 50_000_000n
  await ok(approveIx(msig, 0, amount, dest)); await ok(approveIx(msig, 0, 0n, dest)); await ok(approveIx(msig, 1, amount, dest))
  await refused(executeIx(msig, amount, dest), 'a withdrawn approval')
  await ok(approveIx(msig, 0, amount, dest, { expiry: 20n }))
  svm.warpToSlot(21n)
  await refused(executeIx(msig, amount, dest), 'an approval that expired since')
  await ok(approveIx(msig, 2, amount, dest))
  const e = await ok(executeIx(msig, amount, dest))
  console.log(`execute: ${e.cu} CU`)
})
