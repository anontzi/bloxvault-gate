// Local chains only. The ML-DSA verifier is the real one; Circle and the DEX are stand-ins.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, concat, encodeAbiParameters, encodeFunctionData, keccak256, getContractAddress, pad, toHex, parseAbi } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import * as sdk from '../sdk.mjs';

const art = (n) => JSON.parse(readFileSync(`out/${n}.json`));
const [V, P, F, T, M, R, N] = ['BloxVault', 'BloxVaultProxy', 'BloxVaultFactory', 'MockToken', 'MockMessenger', 'MockRouter', 'MockNft'].map(art);
const DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
const verifierCode = '0x' + readFileSync('vendor/ml-dsa-fv/mldsa44.hex', 'utf8').trim().replace(/^0x/, '');
const user = privateKeyToAccount(generatePrivateKey()), thief = privateKeyToAccount(generatePrivateKey()), bot = privateKeyToAccount(generatePrivateKey());
const mldsa = ml_dsa44.keygen(new Uint8Array(32).fill(5)), wrong = ml_dsa44.keygen(new Uint8Array(32).fill(6));
const key = sdk.keyBlob(mldsa.publicKey), keyHash = keccak256(key);
assert.equal((key.length - 2) / 2, 1312);
const solana = toHex(new Uint8Array(32).fill(7));

// Circle's hook bytes, without and with account creation, and the fee ceiling.
assert.equal(sdk.forwardHook(), '0x636374702d666f72776172640000000000000000000000000000000000000000');
assert.equal(sdk.forwardHook(solana), '0x636374702d666f72776172640000000000000000000000000000000000000021' + '01' + '07'.repeat(32));
assert.equal(sdk.maxBridgeFee(1_000_000n, { minimumFee: 1.4, forwardFee: { high: 125254 } }), 125394n);

const init = { verifier: sdk.initCodeFor(verifierCode) };
const at = (code) => getContractAddress({ opcode: 'CREATE2', from: DEPLOYER, salt: pad('0x00'), bytecode: code });
init.code = concat([V.bytecode, encodeAbiParameters([{ type: 'address' }], [at(init.verifier)])]);
init.factory = concat([F.bytecode, encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [user.address, at(init.code)])]);
const verifier = at(init.verifier), factory = at(init.factory);

let salt; const seen = []; let port = 8700;
for (const id of [196, 8453, 1]) {
  const p = spawn('node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil', ['--chain-id', String(id), '--port', String(++port), '--hardfork', 'prague', '--silent']);
  try {
    const chain = defineChain({ id, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [`http://127.0.0.1:${port}`] } } });
    const pub = createPublicClient({ chain, transport: http(), pollingInterval: 50 }), test = createTestClient({ chain, mode: 'anvil', transport: http() });
    for (let i = 0; ; i++) { try { await pub.getBlockNumber(); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 100)); } }
    for (const a of [user, thief, bot]) await test.setBalance({ address: a.address, value: 10n ** 20n });
    const w = (account) => createWalletClient({ account, chain, transport: http() });
    const wait = async (hash) => { const r = await pub.waitForTransactionReceipt({ hash }); assert.equal(r.status, 'success'); return r; };
    let setup = 0n;
    for (const n of ['verifier', 'code', 'factory']) setup += (await wait(await w(bot).sendTransaction({ to: DEPLOYER, data: concat([pad('0x00'), init[n]]) }))).gasUsed;

    if (!salt) { const t0 = Date.now(); const m = sdk.mine(factory, P.bytecode, user.address, keyHash); salt = m.salt; console.log(`found a 1111 address after ${m.tries} tries, ${Date.now() - t0} ms`); }
    const vault = await pub.readContract({ address: factory, abi: F.abi, functionName: 'vaultAddress', args: [user.address, keyHash, salt] });
    assert.ok(vault.toLowerCase().endsWith('1111')); seen.push(vault);

    // Stand-ins: USDC and the messenger at Circle's real addresses, another token and a DEX.
    const usdc = sdk.USDC[id], other = '0x00000000000000000000000000000000000000aa', router = '0x00000000000000000000000000000000000000bb';
    for (const [address, a] of [[usdc, T], [other, T], [sdk.MESSENGER, M], [router, R]]) await test.setCode({ address, bytecode: a.deployed });
    const mint = (token, v) => w(bot).writeContract({ address: token, abi: T.abi, functionName: 'mint', args: [vault, v] }).then(wait);
    const bal = (token, who) => pub.readContract({ address: token, abi: T.abi, functionName: 'balanceOf', args: [who] });

    // Funds arrive before the vault exists.
    await mint(usdc, 20_000_000n); await mint(other, 500n);
    await wait(await w(bot).sendTransaction({ to: vault, value: 10n ** 18n }));
    const created = await wait(await w(bot).writeContract({ address: factory, abi: F.abi, functionName: 'create', args: [user.address, keyHash, salt] }));
    await wait(await w(bot).sendTransaction({ to: vault, value: 1n })); // and after it exists

    const deadline = BigInt((await pub.getBlock()).timestamp + 3600n);
    const hashOf = (calls, d = deadline, fee = 0n) => pub.readContract({ address: vault, abi: V.abi, functionName: 'orderHash', args: [calls, d, fee] });
    const run = async (calls, { walletKey = user, secret = mldsa.secretKey, blob = key, d = deadline, signed = calls, sigs, fee = 0n, signedFee = fee } = {}) => {
      const s = sigs ?? await sdk.signOrder(await hashOf(signed, d, signedFee), walletKey, secret);
      return { args: [calls, d, fee, s.walletSignature, blob, s.signature], sigs: s };
    };
    const call = (args) => ({ address: vault, abi: V.abi, functionName: 'execute', args });
    const send = async (calls, o) => { const { args, sigs } = await run(calls, o); await pub.simulateContract({ account: bot, ...call(args) }); return { r: await wait(await w(bot).writeContract({ ...call(args), gas: 4_000_000n })), sigs }; };
    const refused = async (why, calls, o) => { const { args } = await run(calls, o); await assert.rejects(pub.simulateContract({ account: bot, ...call(args) }), why); };

    const toThief = sdk.sendToken(usdc, thief.address, 20_000_000n);
    await refused(/ML-DSA signature/, toThief, { secret: wrong.secretKey }); // EVM key leaked
    await refused(/wrong ML-DSA key/, toThief, { secret: wrong.secretKey, blob: sdk.keyBlob(wrong.publicKey) });
    await refused(/wallet signature/, toThief, { walletKey: thief }); // ML-DSA key leaked
    await refused(/signature/, toThief, { signed: sdk.sendToken(usdc, user.address, 1n) }); // changed order
    await refused(/expired/, toThief, { d: 1n });

    const first = await send(sdk.sendToken(other, user.address, 500n)); // any token out
    assert.equal(await bal(other, user.address), 500n);
    await refused(/signature/, sdk.sendToken(other, user.address, 500n), { sigs: first.sigs }); // replay
    const before = await pub.getBalance({ address: thief.address });
    await send(sdk.sendNative(thief.address, 1000n));
    assert.equal((await pub.getBalance({ address: thief.address })) - before, 1000n);
    await send(sdk.sendToken(usdc, user.address, 1_000_000n)); // USDC out, not only to Solana
    await send(sdk.bridgeUsdc(id, solana, 10_000_000n, 500_000n));
    const read = (f) => pub.readContract({ address: sdk.MESSENGER, abi: M.abi, functionName: f });
    assert.equal(await read('amount'), 10_000_000n); assert.equal(await read('domain'), 5); assert.equal(await read('recipient'), solana);
    const swap = { to: router, value: 5n * 10n ** 15n, data: encodeFunctionData({ abi: R.abi, functionName: 'swap', args: [usdc, 9_000_000n] }) };
    const native = await send(sdk.bridgeNative(id, swap, solana, 9_000_000n, 500_000n));
    assert.equal(await read('amount'), 9_000_000n);
    assert.equal(await bal(usdc, vault), 20_000_000n - 1_000_000n - 10_000_000n + 10_000_000n - 9_000_000n);
    const nft = '0x00000000000000000000000000000000000000cc';
    await test.setCode({ address: nft, bytecode: N.deployed });
    await wait(await w(bot).writeContract({ address: nft, abi: N.abi, functionName: 'safeMint', args: [vault, 1n] }));
    await send([{ to: nft, value: 0n, data: encodeFunctionData({ abi: N.abi, functionName: 'transferFrom', args: [vault, user.address, 1n] }) }]);
    assert.equal(await pub.readContract({ address: nft, abi: N.abi, functionName: 'ownerOf', args: [1n] }), user.address);
    // The fee goes to whoever sends the order, only as signed.
    await refused(/signature/, sdk.sendNative(user.address, 1n), { fee: 10n ** 16n, signedFee: 10n ** 15n });
    await refused(/fee/, sdk.sendNative(user.address, 1n), { fee: 10n ** 20n });
    const [had, gas] = [await pub.getBalance({ address: vault }), await pub.getBalance({ address: bot.address })];
    const paid = await send(sdk.sendNative(user.address, 1n), { fee: 10n ** 16n });
    assert.equal(had - (await pub.getBalance({ address: vault })), 1n + 10n ** 16n);
    assert.equal((await pub.getBalance({ address: bot.address })) - gas, 10n ** 16n - paid.r.gasUsed * paid.r.effectiveGasPrice);
    console.log(`chain ${id}: PASS. gas: chain setup ${setup}, create ${created.gasUsed}, one order ${first.r.gasUsed}, native bridge ${native.r.gasUsed}`);
  } finally { p.kill(); }
}
assert.equal(new Set(seen).size, 1);
console.log(`same address on all three chains: ${seen[0]}`);
