// The yard watcher: carries out posted orders and earns their fee. Run it next to your own RPC and key and you are
// a relayer too. An order is taken after `wait` seconds (0 races everyone; the official relayer can wait).
import { decodePost, executionOf } from '../sdk/yard.mjs'
import { relayedTransaction, relayerSigner } from '../sdk/client.mjs'
import { addresses, readLinked } from '../sdk/index.mjs'

export function makeWatcher({ yard, relayer, chain, signer, network, lean, executor, guard, burnMint, wait = 30, now = () => Math.floor(Date.now() / 1000), log = console.log }) {
  const settled = new Set(), payer = relayerSigner(signer.address)
  let burn
  async function run(post) {
    burn ||= { mint: burnMint, tokenProgram: (await chain.account(burnMint)).owner }
    const instructions = await executionOf({ post, payer, executor, guard, burn, chain })
    return relayer.relay(await relayedTransaction({ relayer: payer, blockhash: await chain.blockhash(), instructions, computeUnits: 1_400_000, large: true }))
  }
  /** One pass over the yard. Returns the orders it carried out. */
  return async function pass() {
    const ran = []
    for (const p of (await yard.read()).reverse()) {
      if (settled.has(p.tx) || (p.time && now() - p.time < wait)) continue
      const post = decodePost(p.text)
      if (!post || post.network !== network) { settled.add(p.tx); continue }
      // Only the order the vault has approved right now, not run yet and not expired, can still be carried out.
      const state = await chain.account(post.state)
      const { done } = await addresses(executor, post.state), record = await chain.account(done)
      const u64 = (a, at) => new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(at, true)
      // A linked vault keeps the number of its latest approval in `done`, an old one in the state account.
      const linked = record && readLinked(executor, record)
      const latest = linked ? linked.number : state?.owner === lean ? u64(state, 48) : null
      if (latest !== post.nonce || !record || u64(record, 0) >= post.nonce || await chain.slot() > post.expiry) { settled.add(p.tx); continue }
      try {
        const r = await run(post)
        settled.add(p.tx); ran.push({ ...r, state: post.state })
        log(`yard order #${post.nonce} of ${post.state}: ${r.signature}`)
      } catch (e) { log(`yard order of ${post.state} not run yet: ${String(e.message).split('\n')[0]}`) }
    }
    return ran
  }
}
