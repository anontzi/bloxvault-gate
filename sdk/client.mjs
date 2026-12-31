// Client side of the relayer: an order transaction the relayer pays for, signed here by the vault key (and by any
// extra signer the action needs), with the relayer's own signature left empty for it to add.
import {
  address, pipe, createNoopSigner, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageConfig, appendTransactionMessageInstructions, partiallySignTransactionMessageWithSigners,
  getBase64EncodedWireTransaction, AccountRole,
} from '@solana/kit'

export const CU_ORDER = 800_000
const LOADED = 4 * 1024 * 1024, LOADED_SWAP = 64 * 1024 * 1024

/** The relayer as a signer that signs nothing here: give it to `executeIx` and to instructions it pays for. */
export const relayerSigner = relayerAddress => createNoopSigner(address(relayerAddress))

/** Create a token account if it is missing, paid by the relayer. The order's fee has to cover its rent. */
export const createAtaIx = ({ payer, owner, mint, account, tokenProgram }) => ({
  programAddress: address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
  data: new Uint8Array([1]),
  accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, ...[[account, AccountRole.WRITABLE], [owner, AccountRole.READONLY], [mint, AccountRole.READONLY],
    ['11111111111111111111111111111111', AccountRole.READONLY], [tokenProgram, AccountRole.READONLY]].map(([a, role]) => ({ address: address(a), role }))],
})

/** `instructions` in a v1 transaction paid by `relayer` (a `relayerSigner`), as base64 for POST /tx. */
export async function relayedTransaction({ relayer, blockhash, instructions, computeUnits = CU_ORDER, large = false }) {
  const tx = await partiallySignTransactionMessageWithSigners(pipe(
    createTransactionMessage({ version: 1 }),
    m => setTransactionMessageFeePayerSigner(relayer, m),
    m => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    m => setTransactionMessageConfig({ computeUnitLimit: computeUnits, loadedAccountsDataSizeLimit: large ? LOADED_SWAP : LOADED }, m),
    m => appendTransactionMessageInstructions(instructions, m)))
  return getBase64EncodedWireTransaction(tx)
}
