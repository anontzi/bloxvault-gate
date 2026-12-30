# BloxVault Gate

A self-custody gate to Solana DeFi, owned by you. Every action needs two keys that stay on your device, one of them post-quantum (ML-DSA-44).

**Status: experiment, tested locally only. Not deployed, not audited. Do not send funds anywhere for this.**

## Two programs

| Program | Written in | What it does |
|---|---|---|
| `lean/Gate.lean` | Lean, built with [lean-svm](https://github.com/aeyakovenko/lean-svm) | Checks the vault key and the ML-DSA-44 signature and records an approval |
| `program/` | Rust (Pinocchio) | Holds the funds and runs exactly the approved instruction, once. It can call another program |

## What is proven

`lean/GateProof.lean` proves, about the Lean program: an approval that succeeds passed both checks, the vault key signing the transaction and ML-DSA-44 verification.

What is not proven: the Rust program, what goes into the signed message, that the other Lean instructions never mark an approval, and the compiled bytes (lean-svm certifies its translation, but its read-bounds check reports not certified).

## Tested locally

In LiteSVM, with both programs:

| | Compute units | Transaction size |
|---|---|---|
| Approve | about 458,000 | 2,780 bytes |
| Execute a token transfer | about 8,000 | 429 bytes |
| Approve and send SOL in one transaction | about 464,000 | 2,968 bytes |

The limit is 4,096 bytes. Refused: a wrong or missing key, a changed action, fee or expiry, a replay, a second run, an expired approval, and an approved instruction that tries to use the relayer's signature.

Not tested yet: a real swap route, Privacy Cash, or any DeFi program on a live network.

## Build and test

Needs Node 20+, the Solana build tools and Lean (`elan`).

```sh
npm install
npm run build:lean      # builds lean/build/gate.so and checks the proof
npm run build:program   # builds the executor for the test address of the Lean program
npm test
```

For a real deploy, build the executor with `GATE_LEAN_ID` set to the Lean program's address, and revoke the upgrade authority of both programs: whoever can upgrade either one can take the funds.

## Related

- [bloxvault-bounty](https://github.com/anontzi/bloxvault-bounty): BloxVault v2, live on mainnet with an open 10 SOL bounty

## License

Apache-2.0
