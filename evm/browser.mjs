// What a web app uses to drive an EVM vault: a browser wallet (EIP-1193) plus the ML-DSA-44 key of the 24 words.
// The page never holds the EVM key. Every order needs both signatures.
import { createPublicClient, createWalletClient, custom, http, defineChain, encodeFunctionData, getAddress, keccak256, parseAbi, toHex } from 'viem';
import proxy from './out/BloxVaultProxy.json';
import * as sdk from './sdk.mjs';
import { ABI, postEvmOrder } from './yard.mjs';

export { sendNative, sendToken, bridgeUsdc, maxBridgeFee, USDC } from './sdk.mjs';

const FACTORY = parseAbi([
  'function vaultAddress(address wallet, bytes32 keyHash, bytes32 salt) view returns (address)',
  'function create(address wallet, bytes32 keyHash, bytes32 salt) returns (address)',
  'function owner() view returns (address)',
]);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
// Gas of one order, with room to spare: it sizes the fee for whoever runs it from the yard.
const ORDER_GAS = 2_800_000n;
export const ORDER_MINUTES = 30;

/** config = { chainId, name, coin, rpc, explorer, factory }. `provider` is the wallet's EIP-1193 object. */
export function createEvmEngine({ config, provider, mldsa, yard, seed }) {
  const chain = defineChain({ id: config.chainId, name: config.name, nativeCurrency: { name: config.coin, symbol: config.coin, decimals: 18 },
    rpcUrls: { default: { http: [config.rpc] } }, blockExplorers: { default: { name: 'explorer', url: config.explorer } } });
  const pub = createPublicClient({ chain, transport: http(), pollingInterval: config.pollMs || 2000 });
  const wallet = createWalletClient({ chain, transport: custom(provider) });
  const key = toHex(mldsa.publicKey), keyHash = keccak256(key);
  const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
  let account, salt, vault;

  async function useChain() {
    if (await wallet.getChainId() === config.chainId) return;
    try { await wallet.switchChain({ id: config.chainId }); }
    catch { await wallet.addChain({ chain }); await wallet.switchChain({ id: config.chainId }); }
  }

  /** Ask the wallet for an account, switch it to this chain and work out that account's vault. */
  async function connect() {
    [account] = await wallet.requestAddresses();
    await useChain();
    ({ salt } = sdk.mine(config.factory, proxy.bytecode, account, keyHash));
    const local = await read(config.factory, FACTORY, 'vaultAddress', [account, keyHash, salt]);
    // Never show an address the factory on the chain does not agree with.
    if (!local.toLowerCase().endsWith('1111')) throw new Error('this factory does not match the app: do not send funds');
    vault = getAddress(local);
    return { wallet: account, vault };
  }

  async function state() {
    const [code, coin, usdc, mine, owner] = await Promise.all([
      pub.getCode({ address: vault }), pub.getBalance({ address: vault }), read(sdk.USDC[config.chainId], ERC20, 'balanceOf', [vault]),
      pub.getBalance({ address: account }), read(config.factory, FACTORY, 'owner'),
    ]);
    const created = Boolean(code);
    return { created, coin, usdc, gas: mine, upgradeable: BigInt(owner) !== 0n, nonce: created ? await read(vault, ABI, 'nonce') : 0n };
  }

  const done = async (hash) => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== 'success') throw Object.assign(new Error('the transaction failed on chain'), { hash });
    return hash;
  };

  /** Put the vault on the chain. The connected wallet pays the gas. Funds can arrive before this. */
  async function create() {
    await useChain();
    return done(await wallet.writeContract({ account, address: config.factory, abi: FACTORY, functionName: 'create', args: [account, keyHash, salt] }));
  }

  /** The fee an order signs: none when you send it, else enough to pay a stranger's gas. */
  const feeFor = async (mode) => mode === 'self' ? 0n : (ORDER_GAS * await pub.getGasPrice() * 3n) / 2n;

  /** `mode` 'self': sign and send from your wallet. `mode` 'yard': sign, then post for anyone to send. */
  async function order(calls, { mode = 'yard', fee } = {}) {
    await useChain();
    fee ??= await feeFor(mode);
    const [nonce, block] = await Promise.all([read(vault, ABI, 'nonce'), pub.getBlock()]);
    const deadline = block.timestamp + BigInt(ORDER_MINUTES * 60);
    const hash = await read(vault, ABI, 'orderHash', [calls, deadline, fee]);
    const s = await sdk.signOrder(hash, { signMessage: ({ message }) => wallet.signMessage({ account, message }) }, mldsa.secretKey);
    const args = [calls, deadline, fee, s.walletSignature, key, s.signature];
    // Fails here, before anything is sent or posted, when the order can not run.
    await pub.simulateContract({ account, address: vault, abi: ABI, functionName: 'execute', args });
    if (mode === 'self') return { hash: await done(await wallet.writeContract({ account, address: vault, abi: ABI, functionName: 'execute', args })) };
    const pending = { nonce: String(nonce), deadline: String(deadline), fee: String(fee) };
    await postEvmOrder(yard, seed, { chainId: config.chainId, vault, salt, nonce, args });
    return { pending };
  }

  /** 'done' once an order with that number ran, 'expired', or 'waiting'. */
  async function status(pending) {
    if (await read(vault, ABI, 'nonce') > BigInt(pending.nonce)) return 'done';
    return (await pub.getBlock()).timestamp > BigInt(pending.deadline) ? 'expired' : 'waiting';
  }

  return { connect, state, create, order, status, feeFor, get vault() { return vault; }, get wallet() { return account; } };
}
