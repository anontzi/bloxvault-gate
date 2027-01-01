// Run once after deploying the billboard program: creates the board with its 20 empty slots.
//   node billboard-open.mjs <PROGRAM_ID> <wallet.json>      (set RPC_URL to use your own RPC)
import { readFileSync } from 'node:fs'
import { address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc, createTransactionMessage, getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners } from '@solana/kit'
import { BBLX, board, boardAddress, createBoardInstruction } from '../sdk/billboard.mjs'

const [program, walletFile] = process.argv.slice(2)
const stop = why => { console.error(why); process.exit(1) }
if (!program || !walletFile) stop('Usage: node billboard-open.mjs <PROGRAM_ID> <wallet.json>')
const rpc = createSolanaRpc(process.env.RPC_URL || 'https://api.mainnet-beta.solana.com')
const chain = { async account(a) {
  const { value } = await rpc.getAccountInfo(address(a), { encoding: 'base64', commitment: 'confirmed' }).send()
  return value && { data: Uint8Array.from(Buffer.from(value.data[0], 'base64')), owner: value.owner, lamports: value.lamports }
} }

if (!(await chain.account(program))) stop('No program at that address. Deploy it first.')
const where = await boardAddress(program)
if (await board(chain, program)) { console.log('The board is already open:', where); process.exit(0) }
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(walletFile, 'utf8'))))
const tokenProgram = (await chain.account(BBLX)).owner
const ix = await createBoardInstruction(program, signer, tokenProgram)
const { value: blockhash } = await rpc.getLatestBlockhash().send()
const tx = await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 0 }), m => setTransactionMessageFeePayerSigner(signer, m),
  m => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), m => appendTransactionMessageInstructions([ix], m)))
await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }).send()
console.log('Sent:', getSignatureFromTransaction(tx))
for (let i = 0; i < 40; i++) {
  await new Promise(r => setTimeout(r, 2000))
  if (await board(chain, program)) { console.log('Board open, 20 empty slots:', where); process.exit(0) }
}
stop('Not confirmed yet. Run the same command again to check.')
