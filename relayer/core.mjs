// What the relayer accepts, and why it can not lose money on it.
//
// It signs exactly one kind of transaction: one order carried out by the executor (with its approval in front when
// both fit), plus up to four "create token account if missing" instructions. The relayer is only ever the fee payer:
// its address may appear nowhere else, so nothing in the transaction can move its funds. The order's signed fee must
// cover the transaction fee, the rent of any account created, and MIN_FEE on top, and the whole transaction is
// simulated before it is sent.
import {
  getBase64Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder, decompileTransactionMessage,
  partiallySignTransaction, getBase64EncodedWireTransaction,
} from '@solana/kit'
import { readLinked } from '../sdk/index.mjs'

export class Refused extends Error {}
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const APPROVE_LEN = 8 + 8 + 32 + 2420, APPROVED = 20608, FEE = 20624
const SIGNATURE_FEE = 5000n, MAX_ATAS = 4
const u64 = (b, at) => new DataView(b.buffer, b.byteOffset).getBigUint64(at, true)

export function makeRelayer({ chain, signer, lean, executor, minFee = 100_000n }) {
  async function check(wire) {
    let tx, msg, compiled
    try {
      tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire))
      compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
      if (compiled.version !== 1) throw new Error('not version 1')
      msg = decompileTransactionMessage(compiled)
    } catch (e) { throw new Refused('not a version 1 transaction: ' + e.message) }
    if (msg.feePayer.address !== signer.address) throw new Refused('the fee payer must be this relayer')
    if (BigInt(msg.config?.priorityFeeLamports ?? 0) !== 0n) throw new Refused('no priority fee: the relayer would pay it')

    let execute = null, approve = null
    const atas = []
    for (const ix of msg.instructions) {
      const accounts = ix.accounts ?? [], data = ix.data ?? new Uint8Array(0)
      let pays = false
      if (ix.programAddress === ATA_PROGRAM && data.length === 1 && data[0] === 1 && accounts.length === 6) { atas.push(ix); pays = true }
      else if (ix.programAddress === executor && data[0] === 1 && !execute && accounts.length >= 9) { execute = ix; pays = true }
      else if (ix.programAddress === lean && data.length === APPROVE_LEN && accounts.length === 3 && !approve && !execute) approve = ix
      else throw new Refused('only an approval, one execution and token account creations are relayed')
      if (accounts.some((a, i) => a.address === signer.address && !(pays && i === 0))) throw new Refused('the relayer only pays: it can not be used as an account')
      if (pays && accounts[0].address !== signer.address) throw new Refused('the relayer must be the payer')
    }
    if (!execute) throw new Refused('there is no order to carry out')
    if (atas.length > MAX_ATAS) throw new Refused(`at most ${MAX_ATAS} token accounts per order`)

    const state = execute.accounts[1].address
    let fee
    if (approve) {
      if (approve.accounts[0].address !== state) throw new Refused('the approval is for another vault')
      fee = u64(approve.data, 8)
    } else {
      // The program checks that account 2 is the vault's `done`: a linked vault keeps its approval there.
      const linked = readLinked(executor, await chain.account(execute.accounts[2].address))
      const acc = linked ? null : await chain.account(state)
      if (linked) fee = linked.fee
      else if (!acc || acc.owner !== lean || acc.data.length < FEE + 8 || u64(acc.data, APPROVED) !== 1n) throw new Refused('this vault has no approved order')
      else fee = u64(acc.data, FEE)
    }

    let rent = 0n
    const seen = new Set()
    for (const ix of atas) {
      const account = ix.accounts[1].address
      if (seen.has(account) || await chain.account(account)) continue
      seen.add(account)
      rent += await chain.rent(ix.accounts[5].address === TOKEN_2022 ? 300 : 165)
    }
    // Turning checkpoint mode on makes the vault's mode account, and the relayer pays its rent.
    if (execute.accounts[5]?.address === executor && execute.data.at(-1) === 1) {
      const mode = execute.accounts[9].address
      if (!await chain.account(mode)) rent += await chain.rent(64)
    }
    const cost = SIGNATURE_FEE * BigInt(Object.keys(tx.signatures).length) + rent
    if (fee < cost + minFee) throw new Refused(`the order pays ${fee} lamports; this one needs at least ${cost + minFee}`)
    return { tx, fee, cost }
  }

  /** Check, sign as fee payer, simulate, send. */
  async function relay(wire) {
    const { tx, fee } = await check(wire)
    const signed = await partiallySignTransaction([signer.keyPair], tx)
    if (Object.values(signed.signatures).some(s => !s)) throw new Refused('a signature is missing')
    const out = getBase64EncodedWireTransaction(signed)
    const sim = await chain.simulate(out)
    if (!sim.ok) throw new Refused('refused on chain: ' + sim.why)
    return { ...await chain.send(out), fee: fee.toString() }
  }

  return { check, relay }
}
