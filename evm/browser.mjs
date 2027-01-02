// What a web app uses to drive an EVM vault: a browser wallet (EIP-1193) plus the ML-DSA-44 key of the 24 words.
// With a wallet, the page never holds the vault owner's key. Without one, that key comes from the 24 words.
// Every order needs both signatures.
import { createPublicClient, createWalletClient, custom, http, defineChain, encodeFunctionData, getAddress, keccak256, parseAbi, toHex, concat } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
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

/** A key of its own for one purpose, from the 24 words' seed. */
const fromSeed = (seed, label) => privateKeyToAccount(keccak256(concat([toHex(label), toHex(seed)])));
/** Vault owner when there is no wallet: the 24 words alone then make both signatures. */
export const wordsWallet = (seed) => fromSeed(seed, 'brainblox x layer owner v1');
/** Pays the gas for a wallet that can not use this chain itself. It holds gas money only and signs no order. */
export const gasAccount = (seed) => fromSeed(seed, 'brainblox x layer gas v1');

/** config = { chainId, name, coin, rpc, explorer, factory }. `provider` is the wallet's EIP-1193 object; leave it
 * out to use a vault key made from the 24 words. */
export function createEvmEngine({ config, provider, mldsa, yard, seed }) {
  const chain = defineChain({ id: config.chainId, name: config.name, nativeCurrency: { name: config.coin, symbol: config.coin, decimals: 18 },
    rpcUrls: { default: { http: [config.rpc] } }, blockExplorers: { default: { name: 'explorer', url: config.explorer } } });
  const pub = createPublicClient({ chain, transport: http(), pollingInterval: config.pollMs || 2000 });
  const own = provider ? null : wordsWallet(seed);
  const wallet = provider ? createWalletClient({ chain, transport: custom(provider) }) : null;
  // Who sends the transaction: the wallet itself, the 24 words' own key, or the gas account next to a wallet.
  let via = provider ? 'wallet' : 'words', payer = own;
  const local = (a) => createWalletClient({ account: a, chain, transport: http() });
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
    if (own) account = own.address;
    else {
      [account] = await wallet.requestAddresses();
      // Backpack and Phantom can sign for this chain but can not switch to it. A refusal by the user is not that.
      try { await useChain(); via = 'wallet'; payer = null; }
      catch (e) { if (refused(e)) throw e; via = 'gas'; payer = gasAccount(seed); }
    }
    ({ salt } = sdk.mine(config.factory, proxy.bytecode, account, keyHash));
    const local = await read(config.factory, FACTORY, 'vaultAddress', [account, keyHash, salt]);
    // Never show an address the factory on the chain does not agree with.
    if (!local.toLowerCase().endsWith('1111')) throw new Error('this factory does not match the app: do not send funds');
    vault = getAddress(local);
    return { wallet: account, vault };
  }

  const refused = (e) => e?.code === 4001 || e?.cause?.code === 4001 || /user rejected|user denied/i.test(e?.message || '');
  const sender = () => (via === 'wallet' ? account : payer.address);
  const write = (p) => (via === 'wallet' ? wallet.writeContract({ account, ...p }) : local(payer).writeContract(p));

  async function state() {
    const [code, coin, usdc, mine, owner] = await Promise.all([
      pub.getCode({ address: vault }), pub.getBalance({ address: vault }), read(sdk.USDC[config.chainId], ERC20, 'balanceOf', [vault]),
      pub.getBalance({ address: sender() }), read(config.factory, FACTORY, 'owner'),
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
    if (via === 'wallet') await useChain();
    return done(await write({ address: config.factory, abi: FACTORY, functionName: 'create', args: [account, keyHash, salt] }));
  }

  /** OKB (the native coin) left on the gas account above `keep` is moved into the vault. Nothing to do when the
   *  connected wallet pays its own gas. Returns the amount moved, in wei. */
  async function sweep(keep) {
    if (via === 'wallet') return 0n;
    const spare = (await pub.getBalance({ address: payer.address })) - keep;
    if (spare <= 0n) return 0n;
    // `keep` stays behind; the small gas for this transfer comes out of it.
    await done(await local(payer).sendTransaction({ to: vault, value: spare }));
    return spare;
  }

  /** The fee an order signs: none when you send it, else enough to pay a stranger's gas. */
  const feeFor = async (mode) => mode === 'self' ? 0n : (ORDER_GAS * await pub.getGasPrice() * 3n) / 2n;

  /** `mode` 'self': self-sign, and pay the gas yourself. `mode` 'yard': sign, then post for anyone to send. */
  async function order(calls, { mode = 'yard', fee } = {}) {
    if (via === 'wallet') await useChain();
    fee ??= await feeFor(mode);
    const [nonce, block] = await Promise.all([read(vault, ABI, 'nonce'), pub.getBlock()]);
    const deadline = block.timestamp + BigInt(ORDER_MINUTES * 60);
    const hash = await read(vault, ABI, 'orderHash', [calls, deadline, fee]);
    const s = await sdk.signOrder(hash, own ?? { signMessage: ({ message }) => wallet.signMessage({ account, message }) }, mldsa.secretKey);
    const args = [calls, deadline, fee, s.walletSignature, key, s.signature];
    // Fails here, before anything is sent or posted, when the order can not run.
    await pub.simulateContract({ account: sender(), address: vault, abi: ABI, functionName: 'execute', args });
    if (mode === 'self') return { hash: await done(await write({ address: vault, abi: ABI, functionName: 'execute', args })) };
    const pending = { nonce: String(nonce), deadline: String(deadline), fee: String(fee) };
    await postEvmOrder(yard, seed, { chainId: config.chainId, vault, salt, nonce, args });
    return { pending };
  }

  /** 'done' once an order with that number ran, 'expired', or 'waiting'. */
  async function status(pending) {
    if (await read(vault, ABI, 'nonce') > BigInt(pending.nonce)) return 'done';
    return (await pub.getBlock()).timestamp > BigInt(pending.deadline) ? 'expired' : 'waiting';
  }

  return { connect, state, create, sweep, order, status, feeFor, get vault() { return vault; }, get wallet() { return account; },
    /** 'wallet' | 'words' | 'gas', and the address that needs the gas money. */
    get via() { return via; }, get sender() { return sender(); } };
}
