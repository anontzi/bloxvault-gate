# Design

## Why a new program

BloxVault v2 can send SOL, burn or move one token and close. Its upgrade authority is revoked, so it stays that way. The gate is new, with new addresses.

## Why two programs

The signature checks are written in Lean so they can be proven. Forwarding an instruction with a changing list of accounts did not pass the lean-svm compiler, so a small Rust program does that part. It verifies no signature: it only reads the approval the Lean program recorded in an account only that program can write.

## Keys

- **Vault key (Ed25519):** made only for this vault. It is not your main wallet and never needs SOL.
- **ML-DSA-44 key:** made only for this vault.

Both are locked into a state account when it is created and cannot be swapped later. The funds sit at `["gate", state]` of the executor program. Losing either key locks them: there is no recovery.

## An approval

The signed bytes are `SHAKE256("bxgate01" | network | Lean program | state | number | expiry slot | fee | action hash)`, where the action hash is `sha256(target program | n | n x (account, flags) | data)`.

A new approval replaces the one before it.

## Executing

The relayer supplies the instruction. The executor checks it against the approved hash, records the approval number as done, calls the target program with the authority as signer, then pays the signed fee. A changed program, account, flag or byte of data does not match. A failed call undoes everything, so the approval can still be used until it expires.

Small actions fit approve and execute in one transaction. Larger ones use two.

## Privacy (planned, not built)

- A vault key signs and a relayer pays, so the main wallet does not have to appear on chain.
- Funding would go main wallet, Privacy Cash pool, then vault.
- This only breaks the direct link between sender and receiver. Amounts and timing can still give it away, DeFi actions from the vault are public, and the relayer sees your IP address.

## Open questions

1. Can a program address deposit into Privacy Cash? Its relayer screens the depositing address.
2. Do the accounts of a real swap route fit in the execute transaction?

## Next

1. The two tests above
2. Swaps
3. Perps
4. Lending, staking and LP
