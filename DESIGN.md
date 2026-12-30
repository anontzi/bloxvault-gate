# Design (draft)

Nothing in this file is built yet.

## Why a new program

BloxVault v2 can send SOL, burn or move one token and close. Its upgrade authority is revoked, so it stays that way. The gate is a new program with new vault addresses.

## Keys

- **Vault key (Ed25519):** made only for this vault. It is not your main wallet and never needs SOL.
- **ML-DSA-44 key:** made only for this vault, not reused from a v2 vault.

The vault address comes from both public keys, so the keys cannot be swapped later. Losing either one locks the funds: there is no recovery.

## An order

An order commits to: the network, this program, the vault, the next order number, an expiry, the relayer fee, and one instruction to run (program id, every account with its signer and writable flags, and the data).

## Two transactions

A v2 order is already about 3,100 of 4,096 bytes, so a DeFi instruction with many accounts cannot travel with the signatures.

1. **Approve:** both signatures are checked and the hash of the order is stored.
2. **Execute:** the relayer supplies the instruction. The program checks it against the stored hash, marks the approval used, then calls the target program with the vault as signer.

A changed program, account, flag or byte of data does not match the hash. Limits such as minimum output on a swap live in the instruction data, so they are signed too.

## Privacy

- Orders are signed by the vault key, and a relayer pays the fee, so the main wallet does not have to appear on chain.
- Funding goes main wallet, Privacy Cash pool, then vault.
- This only breaks the direct link between sender and receiver. Amounts and timing can still give it away, DeFi actions from the vault are public, and the relayer sees your IP address.

## Open questions, to test first

1. Can a vault (a program address) deposit into Privacy Cash? Its relayer screens the depositing address.
2. Do the accounts of a real swap route fit in the execute transaction?
3. Is the compute budget enough for both steps?

## Order of work

1. The two tests above
2. Hold and withdraw SOL, SPL tokens and NFTs
3. Swaps
4. Perps
5. Lending, staking and LP
