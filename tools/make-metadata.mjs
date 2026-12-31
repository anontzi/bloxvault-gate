// Writes the explorer metadata of the BloxVault executor: a Codama IDL (program/idl.json) and a security.txt
// (program/security.json). Both are published on chain with the Program Metadata program.
import { writeFileSync } from 'node:fs'

const id = '9i9q7tvUqJ1gCASrXMGA9EGdweBS8AQpn6cwHYC2Fb4C'
const repo = 'https://github.com/anontzi/bloxvault-gate'
const about = 'Self-custody vault. A Lean program checks an ML-DSA-44 (post-quantum) approval, and this program carries out exactly the approved instruction, once.'

const num = format => ({ kind: 'numberTypeNode', format, endian: 'le' })
const rest = { kind: 'bytesTypeNode' }
const arg = (name, type, label) => ({ kind: 'instructionArgumentNode', name, type, display: { kind: 'structFieldDisplayNode', label } })
const disc = n => ({
  kind: 'instructionArgumentNode', name: 'discriminator', defaultValueStrategy: 'omitted', type: num('u8'),
  defaultValue: { kind: 'numberValueNode', number: n }, display: { kind: 'structFieldDisplayNode', skip: 'always' },
})
const acct = (name, isWritable, isSigner, label, docs) => ({
  kind: 'instructionAccountNode', name, isWritable, isSigner, isOptional: false, docs: [docs],
  display: { kind: 'instructionAccountDisplayNode', label },
})
const ix = (name, n, docs, accounts, args, intent) => ({
  kind: 'instructionNode', name, docs: [docs], optionalAccountStrategy: 'programId', accounts,
  arguments: [disc(n), ...args], discriminators: [{ kind: 'fieldDiscriminatorNode', name: 'discriminator', offset: 0 }],
  display: { kind: 'instructionDisplayNode', intent, interpolatedIntent: intent },
})

const state = acct('state', false, false, 'Vault state', 'Owned by the Lean program; holds the approval.')
const system = acct('systemProgram', false, false, 'System program', 'System program.')

const idl = {
  kind: 'rootNode', standard: 'codama', version: '1.9.2',
  program: {
    kind: 'programNode', name: 'bloxVault', publicKey: id, version: '0.1.0', docs: [about],
    instructions: [
      ix('open', 0, 'Opens a vault: swaps 0.02 SOL into BBLX through Jupiter. The accounts of the swap follow these.',
        [acct('payer', true, true, 'Payer', 'Pays for the order counter.'), state, acct('done', true, false, 'Order counter', 'PDA ["done", state].'), system,
          acct('buyer', true, false, 'Buyer', 'PDA ["buy", state]; holds only the SOL being swapped.'), acct('buyerWsol', true, false, 'Buyer wrapped SOL', 'Token account of the buyer.'),
          acct('tokenProgram', false, false, 'Token program', 'Token program.'), acct('vaultToken', true, false, 'Vault BBLX account', 'Token account of the vault.'),
          acct('burnMint', false, false, 'BBLX mint', 'The token every order burns.'), acct('jupiter', false, false, 'Jupiter', 'Jupiter program.'),
          acct('buyerToken', true, false, 'Buyer BBLX account', 'Emptied into the vault and closed.'), acct('burnTokenProgram', false, false, 'BBLX token program', 'Token program of BBLX.'),
          acct('pool', false, false, 'BBLX pool', 'Prices the opening buy.'), acct('poolBase', false, false, 'Pool BBLX reserve', 'Reserve of the pool.'), acct('poolQuote', false, false, 'Pool SOL reserve', 'Reserve of the pool.')],
        [arg('minOut', num('u64'), 'Minimum BBLX out'), arg('swap', rest, 'Swap accounts and data')], 'Open vault'),
      ix('execute', 1, 'Carries out the approved instruction once, signing as the vault, and burns 69 BBLX. The accounts of the approved instruction follow these.',
        [acct('relayer', true, true, 'Relayer', 'Brings the order on chain and gets its fee.'), state, acct('done', true, false, 'Order counter', 'PDA ["done", state].'),
          acct('vault', true, false, 'Vault', 'PDA ["gate", state]; holds the funds.'), system, acct('target', false, false, 'Target program', 'The program of the approved instruction.'),
          acct('vaultToken', true, false, 'Vault BBLX account', 'BBLX is burned from here.'), acct('burnMint', true, false, 'BBLX mint', 'The token every order burns.'),
          acct('burnTokenProgram', false, false, 'BBLX token program', 'Token program of BBLX.'), acct('checkpointMode', true, false, 'Checkpoint mode', 'PDA ["pq", state].'),
          acct('afterglowLatest', false, false, 'Afterglow Latest', 'The newest finalized post-quantum checkpoint.')],
        [arg('wrap', num('u64'), 'Lamports to wrap'), arg('unwrap', num('u8'), 'Unwrap after (1 yes)'), arg('order', rest, 'Floors, flags and instruction data')], 'Run an approved order'),
      ix('queue', 2, 'Notes when an approved order was first seen. Only needed while checkpoint mode is on.',
        [state, acct('done', false, false, 'Order counter', 'PDA ["done", state].'), acct('checkpointMode', true, false, 'Checkpoint mode', 'PDA ["pq", state].')], [], 'Queue an approved order'),
    ],
  },
}

const security = {
  name: 'BloxVault',
  logo: 'https://brainblox.world/icon-512.png',
  description: about,
  notification: 'Not audited. The programs are upgradeable. Keep only what you can afford to lose in a vault.',
  sdk: `${repo}/tree/checkpoint-mode/sdk`,
  project_url: 'https://brainblox.world/',
  contacts: [`link:${repo}/issues`, 'twitter:@brainbloxsol'],
  policy: `${repo}/issues`,
  preferred_languages: ['en'],
  source_code: `${repo}/tree/checkpoint-mode/program`,
  auditors: ['None'],
}

writeFileSync(new URL('../program/idl.json', import.meta.url), JSON.stringify(idl, null, 2) + '\n')
writeFileSync(new URL('../program/security.json', import.meta.url), JSON.stringify(security, null, 2) + '\n')
