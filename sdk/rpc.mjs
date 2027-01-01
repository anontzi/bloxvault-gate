// The `chain` the vault engine needs, over a Solana JSON-RPC URL (an RPC, or a relayer's /rpc). Browser and Node.
import { TOKEN_PROGRAM } from './index.mjs'
import { TOKEN_2022_PROGRAM } from './vault3.mjs'

export function rpcChain(url, { fetch: f = (...a) => fetch(...a), pause = 1000 } = {}) {
  const call = async (method, params) => {
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    const j = await r.json().catch(() => ({ error: 'the RPC did not answer' }))
    if (j.error) throw new Error(j.error.message || j.error)
    return j.result
  }
  const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
  const confirmed = { commitment: 'confirmed' }
  return {
    async account(a) {
      const { value } = await call('getAccountInfo', [a, { encoding: 'base64', ...confirmed }])
      return value && { data: bytes(value.data[0]), owner: value.owner, lamports: BigInt(value.lamports) }
    },
    async accounts(list) {
      const out = []
      for (let i = 0; i < list.length; i += 100) {
        const { value } = await call('getMultipleAccounts', [list.slice(i, i + 100), { encoding: 'base64', ...confirmed }])
        out.push(...value.map(v => v && { data: bytes(v.data[0]), owner: v.owner, lamports: BigInt(v.lamports) }))
      }
      return out
    },
    rent: async size => BigInt(await call('getMinimumBalanceForRentExemption', [size])),
    used: async a => (await call('getSignaturesForAddress', [a, { limit: 1, ...confirmed }])).length > 0,
    slot: async () => BigInt(await call('getSlot', [confirmed])),
    async blockhash() {
      const { value } = await call('getLatestBlockhash', [confirmed])
      return { blockhash: value.blockhash, lastValidBlockHeight: BigInt(value.lastValidBlockHeight) }
    },
    async tokens(owner) {
      const lists = await Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(programId => call('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed', ...confirmed }])))
      return lists.flatMap(l => l.value.map(({ pubkey, account }) => {
        const i = account.data.parsed.info
        return { account: pubkey, mint: i.mint, amount: BigInt(i.tokenAmount.amount), decimals: i.tokenAmount.decimals }
      }))
    },
    async send(wire) {
      const signature = await call('sendTransaction', [wire, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }])
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, pause))
        const { value: [st] } = await call('getSignatureStatuses', [[signature]])
        if (st?.err) throw new Error('the transaction failed: ' + JSON.stringify(st.err))
        if (st && st.confirmationStatus !== 'processed') return signature
      }
      throw new Error('the network did not confirm it in time. Check again in a minute before retrying.')
    },
  }
}
