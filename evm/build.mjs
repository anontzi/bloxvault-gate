// Fixed compiler settings: the contract and vault addresses depend on the exact bytes.
import solc from 'solc';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
const sources = {};
const resolve = (from, spec) => normalize(join(dirname(from), spec));
const add = (f) => {
  if (sources[f]) return;
  sources[f] = { content: readFileSync(f, 'utf8') };
  for (const m of sources[f].content.matchAll(/(?:from\s+|^import\s+)["']([^"']+)["']/gm)) add(resolve(f, m[1]));
};
['src/BloxVault.sol', 'test/Mocks.sol'].forEach(add);
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources, settings: {
  optimizer: { enabled: true, runs: 1000000 }, viaIR: true, evmVersion: 'cancun', metadata: { bytecodeHash: 'none' },
  outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } } } })));
for (const e of out.errors ?? []) if (e.severity === 'error') console.log(e.formattedMessage);
if ((out.errors ?? []).some((e) => e.severity === 'error')) process.exit(1);
mkdirSync('out', { recursive: true });
for (const file of Object.values(out.contracts)) for (const [name, c] of Object.entries(file))
  if (['BloxVault', 'BloxVaultProxy', 'BloxVaultFactory', 'MockToken', 'MockMessenger', 'MockRouter', 'MockNft', 'Attacker'].includes(name))
    writeFileSync(`out/${name}.json`, JSON.stringify({ abi: c.abi, bytecode: '0x' + c.evm.bytecode.object, deployed: '0x' + c.evm.deployedBytecode.object }));
