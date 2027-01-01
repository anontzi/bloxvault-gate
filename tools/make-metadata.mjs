// Writes the explorer metadata of the three BloxVault programs: a Codama IDL and a security.txt for the executor
// (program/idl.json, program/security.json) and for the two Lean programs (lean/metadata/). Both are published on chain with the Program Metadata program.
import { writeFileSync, mkdirSync } from 'node:fs'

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
      ix('approveWithVector', 3, 'Approves one action for a vault that uses Vector. The vault key signs, and the Vector Advance that the ML-DSA-44 key signed is in the same transaction.',
        [acct('done', true, false, 'Vault record', 'PDA ["done", state].'), acct('vaultKey', false, true, 'Vault key', 'The vault\'s Ed25519 key.'),
          acct('vector', false, false, 'Vector account', 'Holds the ML-DSA-44 public key.'), acct('instructions', false, false, 'Instructions sysvar', 'Used to find the Vector Advance.')],
        [arg('state', rest, 'State address, expiry, fee and action hash')], 'Approve an order'),
      ix('openWithVector', 4, 'Opens a new vault that uses Vector from the start. Same accounts as open, plus the Vector account; the state key signs.',
        [acct('payer', true, true, 'Payer', 'Pays for the vault record.')], [arg('open', rest, 'Same data as open')], 'Open vault'),
      ix('closeWithVector', 5, 'Ends a vault that uses Vector: no approval can pass afterwards.',
        [acct('done', true, false, 'Vault record', 'PDA ["done", state].'), acct('vaultKey', false, true, 'Vault key', 'The vault\'s Ed25519 key.'),
          acct('vector', false, false, 'Vector account', 'Holds the ML-DSA-44 public key.'), acct('instructions', false, false, 'Instructions sysvar', 'Used to find the Vector Advance.')],
        [arg('state', rest, 'State address')], 'Close vault'),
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

// openWithVector takes open's accounts, with the Vector account after the pool reserves.
const byName = n => idl.program.instructions.find(i => i.name === n)
byName('openWithVector').accounts = [...byName('open').accounts, acct('vector', false, false, 'Vector account', 'Holds the ML-DSA-44 public key.')]
writeFileSync(new URL('../program/idl.json', import.meta.url), JSON.stringify(idl, null, 2) + '\n')
writeFileSync(new URL('../program/security.json', import.meta.url), JSON.stringify(security, null, 2) + '\n')

// ---- the two Lean programs ----
const sized = (name, size, docs, accounts, args, intent) => ({
  kind: 'instructionNode', name, docs: [docs], optionalAccountStrategy: 'programId', accounts, arguments: args,
  discriminators: [{ kind: 'sizeDiscriminatorNode', size }], display: { kind: 'instructionDisplayNode', intent, interpolatedIntent: intent },
})
const fixed = n => ({ kind: 'fixedSizeTypeNode', size: n, type: rest })
const signature = arg('signature', fixed(2420), 'ML-DSA-44 signature')
const vaultState = acct('state', true, false, 'Vault state', 'Holds the key, the order number and the approval.')
const scratch = acct('scratch', true, false, 'Scratch', 'ML-DSA work space, zeroed before every use.')
const vaultKey = acct('vaultKey', false, true, 'Vault key', 'The Ed25519 key of the vault.')
const node = (name, publicKey, docs, instructions) => ({ kind: 'rootNode', standard: 'codama', version: '1.9.2', program: { kind: 'programNode', name, publicKey, version: '0.1.0', docs: [docs], instructions } })

const gateAbout = 'Checks the vault key and an ML-DSA-44 (post-quantum) signature, and records the approval the BloxVault executor carries out. Written in Lean.'
const guardAbout = 'Checks that an account of a BloxVault vault still holds at least the signed minimum after an order. Read only. Written in Lean.'
const gate = node('bloxVaultGate', 'TSzJMe5ayZsTfEDk43USkwuQXseC4NbrneZrkot8krH', gateAbout, [
  sized('init', 1320, 'Sets up a vault state with its ML-DSA-44 public key.', [acct('state', true, true, 'Vault state', 'The new state account.'), vaultKey],
    [arg('network', num('u64'), 'Network'), arg('mldsaPublicKey', fixed(1312), 'ML-DSA-44 public key')], 'Set up vault'),
  sized('prepare', 0, 'One step of preparing the public key for checking signatures.', [vaultState, scratch], [], 'Prepare vault key'),
  sized('approve', 2468, 'Checks both signatures and records the approval of one instruction.', [vaultState, vaultKey, scratch],
    [arg('expiry', num('u64'), 'Expires at slot'), arg('fee', num('u64'), 'Relayer fee (lamports)'), arg('actionHash', fixed(32), 'Hash of the approved instruction'), signature], 'Approve order'),
  sized('close', 2428, 'Closes the vault state and returns its rent, with both signatures.', [vaultState, acct('vaultKey', true, true, 'Vault key', 'Gets the rent back.'), scratch],
    [arg('expiry', num('u64'), 'Expires at slot'), signature], 'Close vault'),
])
const guard = node('bloxVaultGuard', '9SMFvPQ4fYW5f2iutEcHsFjXPguyzqPQALKn4JQk4foa', guardAbout, [
  sized('check', 8, 'Fails unless the account holds at least the floor. With an authority it is a token account of that authority.',
    [acct('account', false, false, 'Account', 'The SOL or token account checked.'), { ...acct('authority', false, false, 'Authority', 'Owner of the token account.'), isOptional: true }],
    [arg('floor', num('u64'), 'Minimum balance')], 'Check minimum balance'),
])

mkdirSync(new URL('../lean/metadata/', import.meta.url), { recursive: true })
for (const [file, name, description, root] of [['gate', 'BloxVault Gate', gateAbout, gate], ['guard', 'BloxVault Guard', guardAbout, guard]]) {
  writeFileSync(new URL(`../lean/metadata/${file}-idl.json`, import.meta.url), JSON.stringify(root, null, 2) + '\n')
  writeFileSync(new URL(`../lean/metadata/${file}-security.json`, import.meta.url), JSON.stringify({ ...security, name, description, source_code: `${repo}/tree/checkpoint-mode/lean` }, null, 2) + '\n')
}
