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

The signed bytes are `SHAKE256("bxgate01" | network | Lean program | state | number | expiry slot | fee | action hash)`, where the action hash is `sha256(target program | wrap lamports | unwrap flag | n | n x (account, flags) | data)`.

A new approval replaces the one before it.

## Executing

The relayer supplies the instruction. The executor checks it against the approved hash, records the approval number as done, calls the target program with the authority as signer, then pays the signed fee. A changed program, account, flag or byte of data does not match. A failed call undoes everything, so the approval can still be used until it expires.

Small actions fit approve and execute in one transaction. Larger ones use two.

## Swaps

An approval carries one instruction. A token to token swap is one approval: whoever relays can create the token accounts it needs, paying their rent. A swap with native SOL is also one approval: the signed action says how many lamports the executor wraps before the instruction and whether it unwraps afterwards.

The executor lists at most 48 accounts. Jupiter routes asked with `maxAccounts=20` listed 26 to 28.

## Privacy (planned, not built)

- A vault key signs and a relayer pays, so the main wallet does not have to appear on chain.
- Funding would go main wallet, [Privacy Cash](https://github.com/Privacy-Cash/privacy-cash) pool, then vault. A withdrawal from the pool can name any recipient, so the vault receives without signing anything.
- This only breaks the direct link between sender and receiver. Amounts and timing can still give it away, DeFi actions from the vault are public, and the relayer sees your IP address.

Sending privately from the vault means the vault deposits into the pool. From reading their program (commit `f79b82f`, not run here): the depositor only has to sign, with no check that it is a wallet, so a program address can do it through an approved instruction. A deposit proof is valid against the last 100 pool states, so an approval has to be executed soon after it is made. Their service screens depositing addresses. Ask them whether vault addresses are accepted before building this, and do not go around the screening.

## Open questions

1. Does Privacy Cash accept deposits from a vault address through its service?
2. Do routes through markets that did not run in a mainnet copy (BisonFi, ZeroFi) work from the vault on a live network?

## Next

1. The two questions above
2. Swaps
3. Perps
4. Lending, staking and LP

## Floors

Signing an exact instruction fixes what is asked for, not what comes back. A floor fixes the least that must remain in an account. The check only reads accounts, so it can be written and proven in Lean: the executor cannot be, because it has to call programs such as Jupiter and Percolator, which lean-svm's cross-program calls do not cover.
