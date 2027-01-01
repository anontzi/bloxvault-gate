# Design

## Scratch account

ML-DSA needs about 14 KB of working memory. It is not stored in the vault: `prepare`, `approve` and `close` take a scratch account of 14,584 bytes owned by the Lean program. Anyone can pass any such account, so the program zeroes it before each use and nothing left in it matters. One is enough for every vault; it is writable, so approvals that share it run one after another.

## Opening buy

`open` creates the `done` account that every order needs, and buys first. The payer's 0.02 SOL goes to a buyer address (`["buy", state]`) that holds nothing else, so the route the caller passes can not touch vault funds. The BBLX lands in the buyer's own account, is moved to the vault and that account is closed. The minimum is 95% of the constant-product price from the pool's two reserves plus its virtual SOL, read before the swap; pool fees (about 1.2% now) come out of that 5%. Anyone can open any vault, at their own cost. Someone who moves the pool price right before opening can lower the minimum, but still spends the 0.02 SOL at that price. The Pump AMM charges the buyer rent for a volume account, so the caller sends the buyer some SOL first and gets the rest back.

## Burn and close

The executor burns 69 BBLX before the approved instruction; the burn is not proven in Lean. `close` is in the Lean program, with the theorem `close_needs_both`. It returns only the state rent: assets left under the authority become unreachable, and re-creating the state account with the same key would let old signed orders be replayed.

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

## Checkpoint mode (on mainnet, not audited)

The setting is an ordinary signed order whose target is the executor itself, with one data byte (1 on, 0 off), so the Lean program is unchanged and turning it off goes through the same wait. It lives in a 64 byte account `["pq", state]`: on, and the queued approval number, slot, time and action hash.

`queue` (tag 2) is sent in the same transaction as the approval and notes when the order was first seen; calling it again changes nothing. `execute` then requires Afterglow's `Latest` slot to be later than the queued slot, or 24 hours of clock time. The `Latest` address, its owner and its discriminator are checked. A waiting order is signed to stay good for 864,000 slots, so it outlives the fallback.

Orders that skip the wait must pay a fee of at most 0.02 SOL, since the fee is otherwise a way out: a Jupiter swap with a floor above what a vault token account held before (wrapped SOL the order adds itself does not count), or a Jupiter Perps market request whose owner is the authority and whose funds account is the authority's. The second relies on Jupiter Perps paying a request back to its owner.

## Swaps

An approval carries one instruction. A token to token swap is one approval: whoever relays can create the token accounts it needs, paying their rent. A swap with native SOL is also one approval: the signed action says how many lamports the executor wraps before the instruction and whether it unwraps afterwards.

The executor lists at most 48 accounts. Jupiter routes asked with `maxAccounts=20` listed 26 to 28.

## Perps

Jupiter Perps comes first because its markets and liquidity already exist. A trade is two transactions: the vault signs a request, and Jupiter's keeper executes it later. The request is an ordinary approved instruction with the vault address as the owner, so the programs did not change. A floor covers only what leaves the vault with the request. What happens to the position afterwards, price moves, fees and liquidation, is up to Jupiter Perps and needs no signature from the vault.

Percolator stays in local tests for now. A market of our own needs a price source, people who put up the other side and a crank that keeps running.

## Privacy (planned, not built)

[Solana Privacy Rings](https://www.helius.dev/docs/privacy.md) by Helius, live on mainnet since 10 November 2026.

- The default ring hides the asset and the amount. Sender and recipient addresses stay visible. Hiding who pays whom needs an anonymous custom ring, which was not on mainnet when this was written.
- Their SDK (`@heliuslabs/spr` 0.10 alpha) has experimental support for a program address as the owner of a private balance. The vault would spend it by calling their program as an approved instruction, with the vault address as signer. Not tried here.
- A program owner needs its own secret nullifier and viewing keys. The SDK's `ProgramOwner` helper uses a fixed nullifier key; `ShieldedPda` accepts a secret one.
- Private funds are held by their program, so they depend on it as well as on the vault.

## Open questions

1. Can the vault address deposit into and spend from Privacy Rings? The SDK describes it; it has not been run here.
2. Do routes through markets that did not run in a mainnet copy (BisonFi, ZeroFi) work from the vault on a live network?

## Next

1. The two questions above
2. Swaps
3. Perps
4. Lending, staking and LP

## Floors

Signing an exact instruction fixes what is asked for, not what comes back. A floor fixes the least that must remain in an account. The check only reads accounts, so it can be written and proven in Lean: the executor cannot be, because it has to call programs such as Jupiter and Percolator, which lean-svm's cross-program calls do not cover.

## Vector approvals

A linked vault keeps its approval in its own `done` account (PDA `["done", state]`), grown to 128 bytes: last order run (0), vault key (8), Vector account (40), approval number (72), expiry (80), fee (88), action hash (96). `approve` is accepted only as a top-level instruction, signed by the vault key, in a transaction that also has a Vector instruction `Advance` listing the vault's Vector account. Vector checks the ML-DSA-44 signature over the transaction's instructions and its own nonce, so an approval can not be replayed or changed. `execute` then runs it as before.

A new linked vault is opened with the state key signing, so nobody else can claim the address. An old vault links through an order approved the old way, and only to a Vector account that holds the same ML-DSA public key as the vault. Closing clears the vault key and Vector account, so nothing can be approved again.

Trust: Vector and its ML-DSA-44 verifier are Blueshift's programs, upgradeable by them. This path has no Lean proof.
