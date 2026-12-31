// The yard end to end on a local chain: the owner posts, a stranger runs it and is paid.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, concat, encodeAbiParameters, keccak256, getContractAddress, pad } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import * as sdk from '../sdk.mjs';
import { ABI, encodeEvmOrder, decodeEvmOrders, isEvmPost, postEvmOrder } from '../yard.mjs';
import { makeEvmWatcher } from '../watch.mjs';

const art = (n) => JSON.parse(readFileSync(`out/${n}.json`));
const [V, F] = ['BloxVault', 'BloxVaultFactory'].map(art);
const DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const code = '0x' + readFileSync('vendor/ml-dsa-fv/mldsa44.hex', 'utf8').trim().replace(/^0x/, '');
const user = privateKeyToAccount(generatePrivateKey()), runner = privateKeyToAccount(generatePrivateKey()), to = privateKeyToAccount(generatePrivateKey()).address;
const mldsa = ml_dsa44.keygen(new Uint8Array(32).fill(9)), key = sdk.keyBlob(mldsa.publicKey), keyHash = keccak256(key);
const port = 8960;
const anvil = spawn('node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil', ['--chain-id', '196', '--port', String(port), '--hardfork', 'prague', '--silent']);
try {
  const chain = defineChain({ id: 196, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } } });
  const pub = createPublicClient({ chain, transport: http(), pollingInterval: 30 }), node = createTestClient({ chain, mode: 'anvil', transport: http() });
  for (let i = 0; ; i++) { try { await pub.getBlockNumber(); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 100)); } }
  for (const a of [user, runner]) await node.setBalance({ address: a.address, value: 10n ** 20n });
  const w = (account) => createWalletClient({ account, chain, transport: http() });
  const wait = async (hash) => pub.waitForTransactionReceipt({ hash });
  const at = (init) => getContractAddress({ opcode: 'CREATE2', from: DEPLOYER, salt: pad('0x00'), bytecode: init });
  const verifierInit = sdk.initCodeFor(code), codeInit = concat([V.bytecode, encodeAbiParameters([{ type: 'address' }], [at(verifierInit)])]), factoryInit = concat([F.bytecode, encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [user.address, at(codeInit)])]);
  for (const init of [verifierInit, codeInit, factoryInit]) await wait(await w(user).sendTransaction({ to: DEPLOYER, data: concat([pad('0x00'), init]) }));
  const factory = at(factoryInit), salt = pad('0x01');
  await wait(await w(user).writeContract({ address: factory, abi: F.abi, functionName: 'create', args: [user.address, keyHash, salt] }));
  const vault = await pub.readContract({ address: factory, abi: F.abi, functionName: 'vaultAddress', args: [user.address, keyHash, salt] });
  await wait(await w(user).sendTransaction({ to: vault, value: 10n ** 18n }));

  const order = async (value, fee, seconds = 600n) => {
    const calls = sdk.sendNative(to, value), deadline = (await pub.getBlock()).timestamp + seconds;
    const read = (f, args = []) => pub.readContract({ address: vault, abi: ABI, functionName: f, args });
    const s = await sdk.signOrder(await read('orderHash', [calls, deadline, fee]), user, mldsa.secretKey);
    return { chainId: 196, vault, salt, nonce: await read('nonce'), args: [calls, deadline, fee, s.walletSignature, key, s.signature] };
  };
  const posts = [], yard = { async post(_, text) { posts.push({ tx: String(posts.length), time: 0, text }); return posts.length; }, async read(_, { is }) { return posts.filter((p) => is(p.text)).reverse(); } };
  const logs = [], watch = makeEvmWatcher({ yard, pub, wallet: w(runner), factory, wait: 0, log: (m) => logs.push(m) });
  const got = () => pub.getBalance({ address: to });

  const fee = 10n ** 16n, first = await order(1000n, fee);
  const parts = encodeEvmOrder(first);
  assert.ok(parts.length > 1 && parts.every((p) => isEvmPost(p) && p.length < 4000), 'parts fit a memo');
  assert.equal(decodeEvmOrders(parts.slice(1)).length, 0, 'a missing part is no order');
  assert.equal(decodeEvmOrders([parts[0], parts[1].slice(0, -4) + 'AAAA', ...parts.slice(2)]).length, 0, 'a changed part is no order');
  const had = await pub.getBalance({ address: runner.address });
  await postEvmOrder(yard, null, first);
  assert.equal((await watch()).length, 1, logs.join('\n'));
  assert.equal(await got(), 1000n);
  assert.ok((await pub.getBalance({ address: runner.address })) > had, 'the runner earns more than the gas');
  assert.equal((await watch()).length, 0, 'it runs once');
  console.log(`  ok  posted in ${parts.length} parts, run by a stranger who was paid`);

  await postEvmOrder(yard, null, await order(1000n, 1n)); // a fee under the gas
  assert.equal((await watch()).length, 0);
  console.log('  ok  a fee that does not cover gas is left alone');
  posts.length = 0;
  await postEvmOrder(yard, null, { ...(await order(1000n, fee)), salt: pad('0x02') }); // not provably a factory vault
  assert.equal((await watch()).length, 0);
  console.log('  ok  a post that does not match the factory is dropped');
  posts.length = 0;
  await postEvmOrder(yard, null, await order(1000n, fee, 1n));
  await node.increaseTime({ seconds: 100 }); await node.mine({ blocks: 1 });
  assert.equal((await watch()).length, 0);
  assert.equal(await got(), 1000n);
  console.log('  ok  an expired order is dropped');
} finally { anvil.kill(); }
