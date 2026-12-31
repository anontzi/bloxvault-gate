// Attacks on the vault and the verifier, on a local chain. The rule checked everywhere:
// nothing leaves the vault unless both keys signed exactly that.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, concat, encodeAbiParameters, encodeFunctionData, keccak256, getContractAddress, pad, toHex, numberToHex, hexToBytes, getAddress } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import * as sdk from '../sdk.mjs';

const art = (n) => JSON.parse(readFileSync(`out/${n}.json`));
const [V, P, F, T, A] = ['BloxVault', 'BloxVaultProxy', 'BloxVaultFactory', 'MockToken', 'Attacker'].map(art);
const code = '0x' + readFileSync('vendor/ml-dsa-fv/mldsa44.hex', 'utf8').trim().replace(/^0x/, '');
const DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const user = privateKeyToAccount(generatePrivateKey()), thief = privateKeyToAccount(generatePrivateKey()), bot = privateKeyToAccount(generatePrivateKey());
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const mldsa = ml_dsa44.keygen(random(32)), wrong = ml_dsa44.keygen(random(32));
const key = sdk.keyBlob(mldsa.publicKey), keyHash = keccak256(key);
const flip = (hex, bit) => { const b = hexToBytes(hex); b[bit >> 3] ^= 1 << (bit & 7); return toHex(b); };

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const port = 8950;
const anvil = spawn('node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil', ['--chain-id', '196', '--port', String(port), '--hardfork', 'prague', '--silent']);
try {
  const chain = defineChain({ id: 196, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } } });
  const pub = createPublicClient({ chain, transport: http(), pollingInterval: 20 }), node = createTestClient({ chain, mode: 'anvil', transport: http() });
  for (let i = 0; ; i++) { try { await pub.getBlockNumber(); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 100)); } }
  for (const a of [user, thief, bot]) await node.setBalance({ address: a.address, value: 10n ** 20n });
  const w = (account) => createWalletClient({ account, chain, transport: http() });
  // Polls directly: block numbers go backwards after a snapshot revert.
  const mined = async (hash) => { for (let i = 0; i < 500; i++) { try { return await pub.getTransactionReceipt({ hash }); } catch { await new Promise((r) => setTimeout(r, 10)); } } throw new Error(`not mined: ${hash}`); };
  const ok = async (hash) => { const r = await mined(hash); assert.equal(r.status, 'success'); return r; };
  const create2 = async (init) => { await ok(await w(bot).sendTransaction({ to: DEPLOYER, data: concat([pad('0x00'), init]) })); return getContractAddress({ opcode: 'CREATE2', from: DEPLOYER, salt: pad('0x00'), bytecode: init }); };
  const deploy = async (a, args = []) => (await ok(await w(bot).deployContract({ abi: a.abi, bytecode: a.bytecode, args }))).contractAddress;
  const write = async (address, abi, functionName, args, account = bot) => ok(await w(account).writeContract({ address, abi, functionName, args }));
  const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

  const verifier = await create2(sdk.initCodeFor(code));
  const implementation = await create2(concat([V.bytecode, encodeAbiParameters([{ type: 'address' }], [verifier])]));
  const factory = await create2(concat([F.bytecode, encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [bot.address, implementation])]));
  const vaultFor = async (walletAddress, hash, salt) => { await write(factory, F.abi, 'create', [walletAddress, hash, salt]); return read(factory, F.abi, 'vaultAddress', [walletAddress, hash, salt]); };
  const vault = await vaultFor(user.address, keyHash, pad('0x01'));
  const twin = await vaultFor(user.address, keyHash, pad('0x02')); // same keys, another vault
  const usdc = await deploy(T);
  for (const a of [vault, twin]) { await write(usdc, T.abi, 'mint', [a, 1000n]); await node.setBalance({ address: a, value: 10n ** 18n }); }

  const holdings = async () => [await read(usdc, T.abi, 'balanceOf', [vault]), await pub.getBalance({ address: vault }), await read(vault, V.abi, 'nonce')].join(' ');
  const deadline = BigInt((await pub.getBlock()).timestamp + 36000n);
  const steal = sdk.sendToken(usdc, thief.address, 1000n);
  const signed = async (calls, { at = vault, d = deadline, by = user, secret = mldsa.secretKey } = {}) =>
    sdk.signOrder(await read(at, V.abi, 'orderHash', [calls, d, 0n]), by, secret);
  const argsOf = (calls, s, d = deadline, k = key, fee = 0n) => [calls, d, fee, s.walletSignature, k, s.signature];
  const data = (args) => encodeFunctionData({ abi: V.abi, functionName: 'execute', args });
  const simulate = (args, at = vault) => pub.simulateContract({ account: bot, address: at, abi: V.abi, functionName: 'execute', args });
  const refused = async (args, why = /./, at = vault) => { const before = await holdings(); await assert.rejects(simulate(args, at), why); assert.equal(await holdings(), before); };
  const good = await signed(steal); // a real order, used as the base for the attacks

  await test('leaked EVM key, wrong ML-DSA key: refused', async () => {
    const s = await signed(steal, { secret: wrong.secretKey });
    await refused(argsOf(steal, s), /ML-DSA signature/);
    await refused(argsOf(steal, s, deadline, sdk.keyBlob(wrong.publicKey)), /wrong ML-DSA key/);
  });
  await test('leaked ML-DSA key, wrong or missing wallet signature: refused', async () => {
    await refused(argsOf(steal, await signed(steal, { by: thief })), /wallet signature/);
    for (const walletSignature of ['0x', '0x' + '00'.repeat(65), good.walletSignature + '00', good.walletSignature.slice(0, -2)])
      await refused(argsOf(steal, { ...good, walletSignature }), /wallet signature/);
  });
  await test('300 single-bit flips of the ML-DSA signature: all refused', async () => {
    for (let i = 0; i < 300; i++) await refused(argsOf(steal, { ...good, signature: flip(good.signature, Math.floor((i * 2420 * 8) / 300) + (i % 7)) }), /ML-DSA signature/);
  });
  await test('100 single-bit flips of the public key: all refused', async () => {
    for (let i = 0; i < 100; i++) await refused(argsOf(steal, good, deadline, flip(key, Math.floor((i * 1312 * 8) / 100) + (i % 7))), /wrong ML-DSA key/);
  });
  await test('every one of the 520 bits of the wallet signature flipped: all refused', async () => {
    for (let i = 0; i < 520; i++) await refused(argsOf(steal, { ...good, walletSignature: flip(good.walletSignature, i) }), /wallet signature/);
  });
  await test('wrong lengths, and a byte moved from the signature to the key: refused', async () => {
    const sig = good.signature;
    for (const signature of ['0x', sig.slice(0, -2), sig + '00']) await refused(argsOf(steal, { ...good, signature }), /ML-DSA signature/);
    for (const k of ['0x', key.slice(0, -2), key + '00']) await refused(argsOf(steal, good, deadline, k), /wrong ML-DSA key/);
    await refused(argsOf(steal, { ...good, signature: '0x' + sig.slice(4) }, deadline, key + sig.slice(2, 4)), /wrong ML-DSA key/);
  });
  await test('any change to a signed order: refused', async () => {
    const c = steal[0];
    for (const calls of [sdk.sendToken(usdc, user.address, 1000n), [{ ...c, value: 1n }], [{ ...c, to: twin }], [c, c], [c, ...sdk.sendNative(thief.address, 1n)], []])
      await refused(argsOf(calls, good), /wallet signature/);
    await refused(argsOf(steal, good, deadline + 1n), /wallet signature/);
    await refused(argsOf(steal, good, deadline, key, 1n), /wallet signature/); // a fee nobody signed
    await refused(argsOf(steal, await signed(steal, { d: 1n }), 1n), /expired/);
  });
  await test('an order signed for another vault, or another chain: refused', async () => {
    await refused(argsOf(steal, good), /wallet signature/, twin);
    const hash = await read(vault, V.abi, 'orderHash', [steal, deadline, 0n]);
    await node.request({ method: 'anvil_setChainId', params: [8453] });
    assert.notEqual(await read(vault, V.abi, 'orderHash', [steal, deadline, 0n]), hash);
    await assert.rejects(pub.call({ account: bot.address, to: vault, data: data(argsOf(steal, good)) }));
    await node.request({ method: 'anvil_setChainId', params: [196] });
  });
  await test('a contract called by an order can not run another signed order inside it', async () => {
    const attacker = await deploy(A);
    const outer = [{ to: attacker, value: 0n, data: encodeFunctionData({ abi: A.abi, functionName: 'hit' }) }];
    const nonce = await read(vault, V.abi, 'nonce');
    // the next order, pre-signed for nonce + 1
    const inner = keccak256(encodeAbiParameters(
      [{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }] }],
      ['BloxVault order v2', 196n, vault, nonce + 1n, deadline, 0n, steal]));
    const innerSigs = await sdk.signOrder(inner, user, mldsa.secretKey);
    await write(attacker, A.abi, 'load', [vault, data(argsOf(steal, innerSigs))]);
    await refused(argsOf(outer, await signed(outer)), /reentered/);
  });
  await test('one failing call undoes the whole order and keeps the nonce', async () => {
    const calls = [...sdk.sendToken(usdc, user.address, 1n), ...sdk.sendToken(usdc, user.address, 10n ** 9n)];
    const before = await holdings();
    const r = await mined(await w(bot).writeContract({ address: vault, abi: V.abi, functionName: 'execute', args: argsOf(calls, await signed(calls)), gas: 5_000_000n }));
    assert.equal(r.status, 'reverted'); assert.equal(await holdings(), before);
  });
  await test('a sender who starves the order of gas moves nothing at all', async () => {
    const calls = [...sdk.sendToken(usdc, user.address, 1n), ...sdk.sendNative(user.address, 1n)];
    const args = argsOf(calls, await signed(calls));
    let reverted = 0, done = false;
    for (let gas = 200_000n; !done && gas <= 3_000_000n; gas += 50_000n) {
      const snapshot = await node.snapshot(), before = await holdings();
      const r = await mined(await w(bot).writeContract({ address: vault, abi: V.abi, functionName: 'execute', args, gas }));
      if (r.status === 'reverted') { assert.equal(await holdings(), before); reverted++; }
      else { const [u, e, n] = (await holdings()).split(' ').map(BigInt), [u0, e0, n0] = before.split(' ').map(BigInt); assert.deepEqual([u0 - u, e0 - e, n - n0], [1n, 1n, 1n]); done = true; }
      await node.revert({ id: snapshot });
    }
    assert.ok(reverted > 10 && done);
  });
  await test('600 random one-byte changes to a whole transaction: never anything but the signed order', async () => {
    const calls = sdk.sendToken(usdc, user.address, 1n);
    const fresh = async () => data(argsOf(calls, await signed(calls)));
    let tx = await fresh(), same = 0, stopped = 0;
    for (let i = 0; i < 600; i++) {
      const b = hexToBytes(tx), at = Math.floor(Math.random() * b.length);
      b[at] ^= 1 + Math.floor(Math.random() * 255);
      try { await pub.call({ account: bot.address, to: vault, data: toHex(b), gas: 4_000_000n }); } catch { stopped++; continue; }
      // It would succeed, so send it for real and check that it did only what was signed.
      const before = (await holdings()).split(' ').map(BigInt), mine = await read(usdc, T.abi, 'balanceOf', [user.address]);
      await ok(await w(bot).sendTransaction({ to: vault, data: toHex(b), gas: 4_000_000n }));
      assert.deepEqual((await holdings()).split(' ').map(BigInt).map((x, k) => before[k] - x), [1n, 0n, -1n]);
      assert.equal((await read(usdc, T.abi, 'balanceOf', [user.address])) - mine, 1n);
      same++; tx = await fresh();
    }
    console.log(`      ${stopped} refused, ${same} ran exactly as signed (changed bytes that carry no meaning)`);
  });
  await test('a used order, and its mirrored ECDSA twin, can not run again', async () => {
    const calls = sdk.sendToken(usdc, user.address, 1n), s = await signed(calls);
    await write(vault, V.abi, 'execute', argsOf(calls, s));
    await refused(argsOf(calls, s), /wallet signature/);
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n, b = s.walletSignature;
    const mirrored = concat([b.slice(0, 66), pad(numberToHex(N - BigInt('0x' + b.slice(66, 130)))), numberToHex(55 - parseInt(b.slice(130), 16), { size: 1 })]);
    await refused(argsOf(calls, { ...s, walletSignature: mirrored }), /wallet signature/);
  });
  await test('no code with another verifier, and the bare code belongs to nobody', async () => {
    for (const fake of [thief.address, usdc]) await assert.rejects(deploy(V, [fake]), /wrong verifier|revert/);
    await assert.rejects(simulate(argsOf([], await signed([])), implementation), /not a vault/);
  });
  await test('nobody else can create a vault with your address for their keys', async () => {
    const mine = await read(factory, F.abi, 'vaultAddress', [user.address, keyHash, pad('0x03')]);
    await write(factory, F.abi, 'create', [thief.address, keyHash, pad('0x03')], thief);
    assert.equal(await pub.getCode({ address: mine }), undefined);
    await write(factory, F.abi, 'create', [user.address, keyHash, pad('0x03')], thief); // a stranger may create yours
    assert.equal(await read(mine, V.abi, 'wallet'), user.address);
  });
  await test('execute is the only function a vault has that can change anything', async () => {
    const writes = (a) => a.abi.filter((x) => x.type === 'function' && !['view', 'pure'].includes(x.stateMutability)).map((x) => x.name).sort();
    assert.deepEqual(writes(V), ['execute']);
    assert.deepEqual(writes(P), []);
    assert.deepEqual(writes(F), ['create', 'renounce', 'upgrade']);
  });
  await test('only the owner can change the code; vaults keep address, funds and counter; renounce ends it', async () => {
    const next = await deploy(V, [verifier]);
    await assert.rejects(pub.simulateContract({ account: thief, address: factory, abi: F.abi, functionName: 'upgrade', args: [next] }), /not the owner/);
    await assert.rejects(pub.simulateContract({ account: thief, address: factory, abi: F.abi, functionName: 'renounce' }), /not the owner/);
    await assert.rejects(pub.simulateContract({ account: bot, address: factory, abi: F.abi, functionName: 'upgrade', args: [thief.address] }), /no code/);
    const before = await holdings(), address = await read(factory, F.abi, 'vaultAddress', [user.address, keyHash, pad('0x01')]);
    await write(factory, F.abi, 'upgrade', [next]);
    assert.equal(await read(factory, F.abi, 'implementation'), getAddress(next));
    assert.equal(await read(factory, F.abi, 'vaultAddress', [user.address, keyHash, pad('0x01')]), address);
    assert.equal(await holdings(), before);
    assert.equal(await read(vault, V.abi, 'wallet'), user.address);
    await write(factory, F.abi, 'renounce', []);
    await assert.rejects(pub.simulateContract({ account: bot, address: factory, abi: F.abi, functionName: 'upgrade', args: [implementation] }), /not the owner/);
  });
  await test('the deployed verifier against every upstream test vector, valid and invalid', async () => {
    const rows = readFileSync('test/verifier-vectors.txt', 'utf8').trim().split('\n');
    let valid = 0;
    for (const row of rows) {
      const [input, expected, ...note] = row.split(' ');
      const out = await pub.call({ to: verifier, data: input === '-' ? '0x' : '0x' + input.replace(/^0x/, ''), gas: 16_000_000n });
      assert.equal(BigInt(out.data), BigInt(expected), note.join(' '));
      valid += Number(expected);
    }
    console.log(`      ${rows.length} vectors, ${valid} valid, ${rows.length - valid} invalid`);
  });
  console.log(`${passed} attack tests passed`);
} finally { anvil.kill(); }
