# Changelog

## Unreleased

- EVM to Solana bridge order: Circle's Forwarding Service can now create the vault's USDC account, with a fee ceiling from Circle's quote. Local tests only.
- Vault engine (`sdk/vault3.mjs`): open, send, swap, close and take back leftover setup SOL, from the 24 words. Browser bundle (`web/bloxvault3.js`, built by `tools/build-web.mjs`). Local tests only.
- Relayer (`relayer/`) and its client helper (`sdk/client.mjs`): carries out signed orders and pays their fee, and can not be made to spend its own funds. Local tests only.
- `evm/`: a user vault for EVM chains at an address ending `1111`. Any token in; out only with the EVM wallet and ML-DSA-44 signatures; ML-DSA checked by eth-act's Lean-proved verifier (proof rebuilt here); USDC and native bridge to Solana through CCTP. Local tests only, not deployed, not audited.

- First perps round trip on mainnet: a vault opened and closed a $12 SOL short on Jupiter Perps with ML-DSA signed requests, and about $10.48 of the $10.50 came back.
- README: the Percolator link now points to `percolator-lean`, which the test uses.
- First swap from a vault on mainnet: 0.005 SOL to USDC through Jupiter, one ML-DSA signed order, 69 BBLX burned.
- Opening a vault now buys its BBLX: 0.02 SOL through Jupiter, with 5% slippage checked on chain against the BBLX pool. The mainnet executor is upgraded to it.
- Ran the 0.1 SOL vault setup on mainnet: rent, a 0.02 SOL BBLX buy into the vault, then one order with its burn.
- First mainnet order from a test vault: ML-DSA verified on chain, balance floor checked, 69 BBLX burned.
- Deployed the gate, executor and balance guard to Solana mainnet (upgradeable, not audited, no live vault yet). Addresses are in the README.
- `upstream/lsj-replay-key/`: a replay check patch and test for `lean-svm-jit`.
- `multisig/`: a 2-of-3 ML-DSA-44 SOL multisig on lean-svm, with tests and two proofs. Experiment, not deployed.
- The vault state is 20,664 bytes (was 36,560). The ML-DSA workspace moved to a scratch account that one deployment shares and that is zeroed before every use; `prepare`, `approve` and `close` take it as their last account.
- Every executed order burns 69 BBLX from the vault.
- README: roadmap (mainnet deploy, then swaps, perps and the X Layer bridge; LP farming, lending and privacy later).
- README: BBLX is at the core. The app (in progress) buys 0.02 SOL of BBLX into each new vault.
- New `close` instruction (both signatures), proven `close_needs_both`.

## Unreleased

- Signed balance floors, checked by a second Lean program (`lean/Guard.lean`) with proofs for tokens and SOL.
- Percolator test: the vault opens an account, deposits, goes long, closes and withdraws.
- The executor wraps and unwraps native SOL as part of the signed action. The order hash now covers both.
- Ran Jupiter swaps from the vault on a copy of mainnet (Raydium CLMM, Whirlpool).
- The executor lists up to 48 accounts (was 24, too few for real Jupiter routes).
- Test that real route shapes fit and go through the vault.
- Lean program (`lean/Gate.lean`, built with lean-svm): checks both signatures and records an approval.
- Proof (`lean/GateProof.lean`): a successful approval passed both checks.
- Executor program in Rust: runs exactly the approved instruction, once.
- SDK and LiteSVM tests for both programs together.
- First files: README, design draft, license.
