// The X Layer side of the terminal tool. It is a second vault, on X Layer (chain 196), with its own address and its
// own gas (OKB). Orders need both keys: the owner's wallet key and your ML-DSA key. The owner key comes from your 24
// words, unless BLOXVAULT_XKEY points to a file with the private key of a wallet that already owns a vault.
import { readFileSync } from 'node:fs'
import { createPublicClient, createWalletClient, defineChain, http, toHex, isHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import * as evm from '../web/bloxvault-evm.js'

export const XLAYER = { chainId: 196, name: 'X Layer', coin: 'OKB', rpc: 'https://rpc.xlayer.tech', explorer: 'https://www.oklink.com/xlayer', factory: '0x9aCE96C187bE1d4146fEd83047168b57339dd0ba', iris: 'https://iris-api.circle.com' }
export { evm }

export async function openXLayer({ config = XLAYER, seed, mldsa, yard, keyFile }) {
  const chain = defineChain({ id: config.chainId, name: config.name, nativeCurrency: { name: config.coin, symbol: config.coin, decimals: 18 }, rpcUrls: { default: { http: [config.rpc] } } })
  const pub = createPublicClient({ chain, transport: http(), pollingInterval: config.pollMs || 2000 })
  let account = evm.wordsWallet(seed), provider
  if (keyFile) {
    account = privateKeyToAccount(readFileSync(keyFile, 'utf8').trim())
    const wallet = createWalletClient({ account, chain, transport: http() }), big = v => v === undefined ? undefined : BigInt(v)
    provider = { async request({ method, params }) {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [account.address]
      if (method === 'eth_chainId') return toHex(config.chainId)
      if (method === 'wallet_switchEthereumChain') return null
      if (method === 'personal_sign') return account.signMessage({ message: isHex(params[0]) ? { raw: params[0] } : params[0] })
      if (method === 'eth_sendTransaction') { const t = params[0]; return wallet.sendTransaction({ to: t.to, data: t.data, value: big(t.value), gas: big(t.gas) }) }
      return pub.request({ method, params })
    } }
  }
  const engine = evm.createEvmEngine({ config, provider, seed, mldsa, yard })
  const { vault, wallet } = await engine.connect()
  return {
    engine, vault, owner: wallet,
    /** Send the owner wallet's spare OKB somewhere else. */
    async sweep(to) {
      const have = await pub.getBalance({ address: account.address }), price = await pub.getGasPrice(), value = have - price * 2n * 30_000n
      if (value <= 0n) return null
      const hash = await createWalletClient({ account, chain, transport: http() }).sendTransaction({ to, value, gas: 30_000n, maxFeePerGas: price * 2n, maxPriorityFeePerGas: 0n })
      await pub.waitForTransactionReceipt({ hash, timeout: 180_000 })
      return { hash, value }
    },
  }
}
