// The yard runner for one EVM chain: sends posted orders that pay more than their gas. Anyone can run one.
//   CHAIN_ID=196 RPC_URL=<rpc> FACTORY=0x.. RUNNER_KEY=0x.. node evm/watch.mjs
//   WAIT (seconds before taking a post, default 30), YARD_URL (the Edgenet RPC).
import { createPublicClient, createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { edgenetYard, EDGENET } from '../sdk/yard.mjs';
import { ABI, FACTORY_ABI, isEvmPost, decodeEvmOrders } from './yard.mjs';

export function makeEvmWatcher({ yard, pub, wallet, factory, wait = 30, now = () => Math.floor(Date.now() / 1000), log = console.log }) {
  const settled = new Set();
  async function take(o) {
    const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
    // Only a vault made by our factory is sure to pay: anything else is dropped before a wei is spent on it.
    const [owner, keyHash, nonce] = await Promise.all(['wallet', 'keyHash', 'nonce'].map((f) => read(o.vault, ABI, f)));
    if ((await read(factory, FACTORY_ABI, 'vaultAddress', [owner, keyHash, o.salt])).toLowerCase() !== o.vault.toLowerCase()) return 'drop';
    const [, deadline, fee] = o.args;
    if (nonce !== o.nonce || deadline < BigInt((await pub.getBlock()).timestamp)) return 'drop';
    const tx = { account: wallet.account, to: o.vault, data: o.data };
    const gas = await pub.estimateGas(tx); // fails when a signature or a call does
    const price = await pub.getGasPrice();
    if (fee < gas * price) return 'low fee';
    const hash = await wallet.sendTransaction({ ...tx, gas: (gas * 12n) / 10n });
    const r = await pub.waitForTransactionReceipt({ hash });
    return r.status === 'success' ? hash : 'reverted';
  }
  /** One pass over the yard. Returns the orders it carried out. */
  return async function pass() {
    const posts = (await yard.read(200, { is: isEvmPost, tag: 'bloxvault-evm' })).filter((p) => !p.time || now() - p.time >= wait);
    const chainId = await pub.getChainId(), ran = [];
    for (const o of decodeEvmOrders(posts.map((p) => p.text).reverse())) {
      const k = `${o.vault} ${o.id}`;
      if (o.chainId !== chainId || settled.has(k)) continue;
      try {
        const out = await take(o);
        if (out.startsWith('0x')) { ran.push({ ...o, hash: out }); log(`yard order #${o.nonce} of ${o.vault}: ${out}`); }
        if (out !== 'low fee') settled.add(k); // a fee too low today may cover gas later
      } catch (e) { log(`yard order of ${o.vault} not run yet: ${String(e.shortMessage || e.message).split('\n')[0]}`); }
    }
    return ran;
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const need = (k) => process.env[k] || (console.error(`set ${k}`), process.exit(1));
  const rpc = need('RPC_URL'), id = Number(need('CHAIN_ID'));
  const chain = defineChain({ id, name: `chain ${id}`, nativeCurrency: { name: 'coin', symbol: 'COIN', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account: privateKeyToAccount(need('RUNNER_KEY')), chain, transport: http() });
  const pass = makeEvmWatcher({ yard: edgenetYard({ url: process.env.YARD_URL || EDGENET }), pub, wallet, factory: need('FACTORY'), wait: Number(process.env.WAIT || 30) });
  console.log(`EVM yard runner ${wallet.account.address} on chain ${id}`);
  const loop = () => pass().catch((e) => console.error('yard watch:', e.message)).finally(() => setTimeout(loop, 5000));
  loop();
}
