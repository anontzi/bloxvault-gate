// The open relay yard for EVM vaults: the same memos on Solana Edgenet the Solana vault uses. A post is the whole
// `execute` call, signatures included, so anyone can send it and be paid the fee signed in it. It is too long for
// one memo, so it goes in parts.
import { encodeFunctionData, decodeFunctionData, keccak256, parseAbi, bytesToHex, hexToBytes } from 'viem';

export const ABI = parseAbi([
  'struct Call { address to; uint256 value; bytes data; }',
  'function execute(Call[] calls, uint256 deadline, uint256 fee, bytes walletSignature, bytes key, bytes signature)',
  'function orderHash(Call[] calls, uint256 deadline, uint256 fee) view returns (bytes32)',
  'function nonce() view returns (uint256)',
  'function wallet() view returns (address)',
  'function keyHash() view returns (bytes32)',
]);
export const FACTORY_ABI = parseAbi(['function vaultAddress(address wallet, bytes32 keyHash, bytes32 salt) view returns (address)']);

const PART = 3400; // characters of base64 per memo, well under what one Edgenet transaction holds
const HEAD = /^bloxvault-evm (\d+) (0x[0-9a-fA-F]{40}) (0x[0-9a-f]{64}) (\d+) (0x[0-9a-f]{16}) (\d)\/(\d) ([A-Za-z0-9+/=]+)$/;
export const isEvmPost = (text) => HEAD.test(text);

/** order = { chainId, vault, salt, nonce, args: [calls, deadline, fee, walletSignature, key, signature] }. */
export function encodeEvmOrder({ chainId, vault, salt, nonce, args }) {
  const data = encodeFunctionData({ abi: ABI, functionName: 'execute', args });
  let bin = '';
  for (const x of hexToBytes(data)) bin += String.fromCharCode(x);
  const b64 = btoa(bin);
  const id = keccak256(data).slice(0, 18), n = Math.ceil(b64.length / PART);
  if (n > 9) throw new Error('this order is too large for the yard: run it yourself');
  return Array.from({ length: n }, (_, i) => `bloxvault-evm ${chainId} ${vault} ${salt} ${nonce} ${id} ${i + 1}/${n} ${b64.slice(i * PART, (i + 1) * PART)}`);
}

/** The complete orders among some posts. A changed or missing part makes its order disappear. */
export function decodeEvmOrders(texts) {
  const groups = new Map();
  for (const t of texts) {
    const m = String(t).match(HEAD);
    if (!m) continue;
    const [, chainId, vault, salt, nonce, id, i, n, chunk] = m, k = [chainId, vault, salt, nonce, id, n].join();
    const g = groups.get(k) ?? groups.set(k, { chainId: Number(chainId), vault, salt, nonce: BigInt(nonce), id, parts: Array(Number(n)).fill(null) }).get(k);
    if (i >= 1 && i <= n) g.parts[i - 1] = chunk;
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.parts.includes(null)) continue;
    try {
      const data = bytesToHex(Uint8Array.from(atob(g.parts.join('')), (c) => c.charCodeAt(0)));
      if (keccak256(data).slice(0, 18) !== g.id) continue; out.push({ ...g, data, args: decodeFunctionData({ abi: ABI, data }).args }); } catch { /* not an order */ }
  }
  return out;
}

/** Post an order with the yard from ../sdk/yard.mjs (`seed` = the 24 words' key, which pays the Edgenet test gas). */
export async function postEvmOrder(yard, seed, order) {
  const sent = [];
  for (const part of encodeEvmOrder(order)) sent.push(await yard.post(seed, part));
  return sent;
}
