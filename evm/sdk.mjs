// Client side: the ML-DSA-44 key in the form the verifier reads, orders, and bridge calls.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { concat, encodeFunctionData, keccak256, pad, parseAbi, toHex, getContractAddress, encodeAbiParameters } from 'viem';

export const MESSENGER = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'; // Circle TokenMessengerV2
export const USDC = {
  1: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 196: '0xB6CEceAB302E2E4948951eE7843FC24E92933061',
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 42161: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  10: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', 137: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
};

// Runtime code to init code: the verifier is published as-is.
export const initCodeFor = (runtime) => concat([`0x61${((runtime.length - 2) / 2).toString(16).padStart(4, '0')}80600a5f395ff3`, runtime]);

// The same ML-DSA-44 key pair as the Solana vault, as its 1312 raw bytes.
export const keyBlob = (publicKey) => toHex(publicKey);

// Find a salt that gives an address ending 1111.
export function mine(factory, vaultBytecode, verifier, wallet, keyHash, ending = '1111') {
  const code = keccak256(concat([vaultBytecode, encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'bytes32' }], [verifier, wallet, keyHash])]));
  for (let n = 0n; ; n++) {
    const salt = pad(toHex(n));
    const hash = keccak256(concat(['0xff', factory, salt, code]));
    if (hash.endsWith(ending)) return { salt, tries: Number(n) };
  }
}

export async function signOrder(hash, walletAccount, mldsaSecretKey) {
  return {
    walletSignature: await walletAccount.signMessage({ message: { raw: hash } }),
    signature: toHex(ml_dsa44.sign(Buffer.from(hash.slice(2), 'hex'), mldsaSecretKey)),
  };
}

const erc20 = parseAbi(['function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)']);
const cctp = parseAbi(['function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)']);

export const sendToken = (token, to, amount) => [{ to: token, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [to, amount] }) }];
export const sendNative = (to, amount) => [{ to, value: amount, data: '0x' }];

// Circle's Forwarding Service mints on Solana for you. Its hook is "cctp-forward", a version and a data length.
// With the Solana vault's owner address appended, Circle also creates the vault's USDC account.
export function forwardHook(solanaOwner) {
  const magic = pad(toHex('cctp-forward'), { size: 24, dir: 'right' });
  const data = solanaOwner ? concat(['0x01', solanaOwner]) : '0x';
  return concat([magic, toHex(0, { size: 4 }), toHex((data.length - 2) / 2, { size: 4 }), data]);
}

// The most Circle may take, from https://iris-api.circle.com/v2/burn/USDC/fees/37/5?forward=true
// (add &includeRecipientSetup=true when the account has to be created). minimumFee is in basis points.
export function maxBridgeFee(amount, quote) {
  const milliBps = BigInt(Math.ceil(quote.minimumFee * 1000));
  return (amount * milliBps + 9_999_999n) / 10_000_000n + BigInt(quote.forwardFee.high);
}

// USDC to the vault's USDC account on Solana (bytes32). If that account does not exist yet, pass the vault's
// owner address (bytes32) too.
export function bridgeUsdc(chainId, solanaUsdcAccount, amount, maxFee, solanaOwner) {
  const usdc = USDC[chainId];
  if (!usdc) throw new Error(`no USDC address for chain ${chainId}`);
  return [
    { to: usdc, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [MESSENGER, amount] }) },
    { to: MESSENGER, value: 0n, data: encodeFunctionData({ abi: cctp, functionName: 'depositForBurnWithHook',
      args: [amount, 5, solanaUsdcAccount, usdc, pad('0x00'), maxFee, 1000, forwardHook(solanaOwner)] }) },
  ];
}

// Native coin: swap to USDC, then bridge the minimum the swap must give. Anything above stays in the vault.
export function bridgeNative(chainId, swap, solanaUsdcAccount, minUsdc, maxFee, solanaOwner) {
  return [swap, ...bridgeUsdc(chainId, solanaUsdcAccount, minUsdc, maxFee, solanaOwner)];
}
