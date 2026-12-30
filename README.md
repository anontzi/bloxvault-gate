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
| Execute a USDC to SOL route shape (26 accounts) | about 12,000 without the swap | 890 bytes |
| Execute a SOL to BONK route shape (28 accounts) | about 13,000 without the swap | 990 bytes |

The limit is 4,096 bytes. Refused: a wrong or missing key, a changed action, fee or expiry, a replay, a second run, an expired approval, and an approved instruction that tries to use the relayer's signature.

The two route shapes are Jupiter's answers with `maxAccounts=20`, run against a program that accepts anything, so they show a route fits, not that the swap works. The vault lists at most 48 accounts, and routes asked with `maxAccounts=40` were larger than that, so a client has to ask for small routes.

Not tested yet: a swap through Jupiter itself, Privacy Cash (see [DESIGN.md](DESIGN.md)), or any DeFi program on a live network.

## Build and test

Needs Node 20+, the Solana build tools and Lean (`elan`).

```sh
npm install
npm run build:lean      # builds lean/build/gate.so and checks the proof
npm run build:program   # builds the executor for the test address of the Lean program
npm run build:noop      # the stand-in program for the route test
npm test
```

For a real deploy, build the executor with `GATE_LEAN_ID` set to the Lean program's address, and revoke the upgrade authority of both programs: whoever can upgrade either one can take the funds.

## Related

- [bloxvault-bounty](https://github.com/anontzi/bloxvault-bounty): BloxVault v2, live on mainnet with an open 10 SOL bounty

## License

Apache-2.0
