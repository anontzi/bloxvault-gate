// The X Layer commands against a local chain (anvil) with the real vault contracts and a stand-in USDC.
// Needs the EVM build: cd evm && npm install && node build.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, createWalletClient, createTestClient, http, defineChain, concat, encodeAbiParameters, getContractAddress, pad } from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { run } from '../tools/bloxvault.mjs'

const root = p => new URL('../evm/' + p, import.meta.url).pathname
const anvilBin = root('node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil')
const ready = existsSync(anvilBin) && existsSync(root('out/BloxVault.json'))

test('xlayer: status, create, send, and the guards', { skip: !ready && 'EVM build not there' }, async () => {
  const sdk = await import('../evm/sdk.mjs')
  const art = n => JSON.parse(readFileSync(root(`out/${n}.json`)))
  const [V, F] = ['BloxVault', 'BloxVaultFactory'].map(art)
  const DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c'
  const code = '0x' + readFileSync(root('vendor/ml-dsa-fv/mldsa44.hex'), 'utf8').trim().replace(/^0x/, '')
  const port = 8973, rpc = `http://127.0.0.1:${port}`
  const anvil = spawn(anvilBin, ['--chain-id', '196', '--port', String(port), '--hardfork', 'prague', '--silent'])
  try {
    const chain = defineChain({ id: 196, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } })
    const pub = createPublicClient({ chain, transport: http(), pollingInterval: 30 }), node = createTestClient({ chain, mode: 'anvil', transport: http() })
    for (let i = 0; ; i++) { try { await pub.getBlockNumber(); break } catch (e) { if (i > 100) throw e; await new Promise(r => setTimeout(r, 100)) } }
    const dep = privateKeyToAccount(generatePrivateKey()), to = privateKeyToAccount(generatePrivateKey()).address
    await node.setBalance({ address: dep.address, value: 10n ** 20n })
    const w = createWalletClient({ account: dep, chain, transport: http() })
    const at = init => getContractAddress({ opcode: 'CREATE2', from: DEPLOYER, salt: pad('0x00'), bytecode: init })
    const verifier = sdk.initCodeFor(code), impl = concat([V.bytecode, encodeAbiParameters([{ type: 'address' }], [at(verifier)])])
    const factory = concat([F.bytecode, encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [dep.address, at(impl)])])
    for (const init of [verifier, impl, factory]) await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: DEPLOYER, data: concat([pad('0x00'), init]) }) })
    const xconfig = { chainId: 196, name: 'local', coin: 'E', rpc, explorer: 'x', factory: at(factory), pollMs: 30 }
    await node.setCode({ address: sdk.USDC[196], bytecode: art('MockToken').deployed })

    const chainStub = { async account() { return null }, async used() { return false } }   // no Solana vault needed here
    const keyDir = mkdtempSync(join(tmpdir(), 'xkey-'))
    for (const mode of ['24 words', 'wallet key file']) {
      const env = {}
      if (mode !== '24 words') { env.BLOXVAULT_XKEY = join(keyDir, 'key'); writeFileSync(env.BLOXVAULT_XKEY, generatePrivateKey()) }
      let out = [], answer = 'yes'
      const cli = async (...argv) => { out = []; await run(argv, { env, ask: async () => answer, say: s => out.push(String(s)), deps: { chain: chainStub, xconfig, seed: async () => new Uint8Array(32).fill(mode === '24 words' ? 5 : 6) } }); return out.join('\n') }
      const first = await cli('xlayer')
      const owner = /Owner wallet\s+(0x\w{40})/.exec(first)[1], vault = /Vault address\s+(0x\w{40})/.exec(first)[1]
      await assert.rejects(cli('xlayer', 'create'), /send a little OKB/)
      await node.setBalance({ address: owner, value: 10n ** 18n })
      assert.match(await cli('xlayer', 'create'), /Vault made/)
      await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: vault, value: 10n ** 15n }) })
      answer = 'no'
      await assert.rejects(cli('xlayer', 'send', 'okb', '0.0001', to), /nothing was sent/)
      answer = 'yes'
      const before = await pub.getBalance({ address: to })
      assert.match(await cli('xlayer', 'send', 'okb', '0.0001', to), /Done:/)
      assert.equal(await pub.getBalance({ address: to }) - before, 10n ** 14n, mode)
      await assert.rejects(cli('xlayer', 'send', 'usdc', '1', to), /holds less/)
      assert.match(await cli('xlayer', 'sweep', to), /Done:/)
    }
  } finally { anvil.kill() }
})
