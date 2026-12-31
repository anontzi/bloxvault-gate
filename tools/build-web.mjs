// Bundles sdk/browser.mjs into web/bloxvault3.js, one file a web app can import with no CDN.
//   node tools/build-web.mjs        (needs esbuild: npm i -D esbuild)
import { build } from 'esbuild'
const out = new URL('../web/bloxvault3.js', import.meta.url).pathname
await build({
  entryPoints: [new URL('../sdk/browser.mjs', import.meta.url).pathname], outfile: out,
  bundle: true, format: 'esm', minify: true, target: 'es2022', legalComments: 'eof',
  banner: { js: '// BloxVault Gate web SDK, built from sdk/browser.mjs by tools/build-web.mjs. Source: https://github.com/anontzi/bloxvault-gate' },
})
console.log('web/bloxvault3.js written')

// The EVM vault (needs `npm install` and `node build.mjs` in evm/ first).
await build({
  entryPoints: [new URL('../evm/browser.mjs', import.meta.url).pathname], outfile: new URL('../web/bloxvault-evm.js', import.meta.url).pathname,
  bundle: true, format: 'esm', minify: true, target: 'es2022', legalComments: 'eof',
  banner: { js: '// BloxVault EVM web SDK, built from evm/browser.mjs by tools/build-web.mjs. Source: https://github.com/anontzi/bloxvault-gate' },
})
console.log('web/bloxvault-evm.js written')
