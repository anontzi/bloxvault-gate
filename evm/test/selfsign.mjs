// Self-sign on a local chain: a vault made from the 24 words alone, and a wallet that can sign but not switch chain.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, concat, encodeAbiParameters, getContractAddress, pad, isHex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import * as sdk from '../sdk.mjs';

await build({ entryPoints: ['browser.mjs'], bundle: true, platform: 'node', format: 'esm', outfile: 'out/browser.test.mjs', logLevel: 'error' });
const E = await import('../out/browser.test.mjs');
const art = (n) => JSON.parse(readFileSync(`out/${n}.json`));
const [V, F] = ['BloxVault', 'BloxVaultFactory'].map(art);
const DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const code = '0x' + readFileSync('vendor/ml-dsa-fv/mldsa44.hex', 'utf8').trim().replace(/^0x/, '');
const port = 8962, rpc = `http://127.0.0.1:${port}`;
const anvil = spawn('node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil', ['--chain-id', '196', '--port', String(port), '--hardfork', 'prague', '--silent']);
try {
  const chain = defineChain({ id: 196, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(), pollingInterval: 30 }), node = createTestClient({ chain, mode: 'anvil', transport: http() });
  for (let i = 0; ; i++) { try { await pub.getBlockNumber(); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 100)); } }
  const dep = privateKeyToAccount(generatePrivateKey()), to = privateKeyToAccount(generatePrivateKey()).address;
  await node.setBalance({ address: dep.address, value: 10n ** 20n });
  const w = createWalletClient({ account: dep, chain, transport: http() });
  const at = (init) => getContractAddress({ opcode: 'CREATE2', from: DEPLOYER, salt: pad('0x00'), bytecode: init });
  const verifierInit = sdk.initCodeFor(code), codeInit = concat([V.bytecode, encodeAbiParameters([{ type: 'address' }], [at(verifierInit)])]);
  const factoryInit = concat([F.bytecode, encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [dep.address, at(codeInit)])]);
  for (const init of [verifierInit, codeInit, factoryInit]) await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: DEPLOYER, data: concat([pad('0x00'), init]) }) });
  const config = { chainId: 196, name: 'local', coin: 'E', rpc, explorer: 'x', factory: at(factoryInit), pollMs: 30 };
  await node.setCode({ address: E.USDC[196], bytecode: art('MockToken').deployed });
  const seed = new Uint8Array(32).fill(5), mldsa = ml_dsa44.keygen(seed);

  const run = async (name, engine, expectVia) => {
    await engine.connect();
    assert.equal(engine.via, expectVia, name);
    await assert.rejects(engine.create(), `${name}: no gas, no create`);
    await node.setBalance({ address: engine.sender, value: 10n ** 18n });
    await engine.create();
    assert.equal((await engine.state()).created, true);
    await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: engine.vault, value: 10n ** 15n }) });
    await engine.order(E.sendNative(to, 1000n), { mode: 'self' });
    console.log(`ok  ${name}: created and sent, self-signed, via ${engine.via}`);
    return engine;
  };

  const a = await run('24 words only', E.createEvmEngine({ config, mldsa, seed }), 'words');
  assert.equal(a.wallet, E.wordsWallet(seed).address);

  // A wallet like Backpack: signs messages, refuses every other chain, and must never be asked to send.
  const key = privateKeyToAccount(generatePrivateKey()), asked = [];
  const provider = { async request({ method, params }) {
    asked.push(method);
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [key.address];
    if (method === 'eth_chainId') return '0x1';
    if (method === 'personal_sign') return key.signMessage({ message: isHex(params[0]) ? { raw: params[0] } : params[0] });
    if (method.startsWith('wallet_')) throw Object.assign(new Error('Disconnected from chain'), { code: 4900 });
    throw new Error('the wallet was asked to ' + method);
  } };
  const b = await run('wallet that can not switch chain', E.createEvmEngine({ config, provider, mldsa, seed }), 'gas');
  assert.equal(b.wallet, key.address);
  assert.equal(b.sender, E.gasAccount(seed).address);
  assert.ok(!asked.includes('eth_sendTransaction'));

  // Saying no to the switch is not the same as a wallet that can not.
  const no = { async request({ method }) {
    if (method === 'eth_requestAccounts') return [key.address];
    if (method === 'eth_chainId') return '0x1';
    throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
  } };
  await assert.rejects(E.createEvmEngine({ config, provider: no, mldsa, seed }).connect());
  console.log('ok  a refused switch stays refused');
} finally { anvil.kill(); }
