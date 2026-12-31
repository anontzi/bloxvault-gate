# ML-DSA multisig on lean-svm (experiment)

A 2-of-3 SOL multisig written in Lean and compiled with [lean-svm](https://github.com/aeyakovenko/lean-svm). Members are ML-DSA-44 keys. A normal wallet only pays fees: no Ed25519 key can move the funds.

Local tests only. Not deployed, not audited.

## How it works

1. Each member creates a key account and prepares the ML-DSA public key in it (1 + 21 transactions).
2. A multisig account is created with three different keys and a threshold of 2 or 3.
3. Each member sends one approval for an amount and a destination.
4. Anyone can then execute the transfer. The nonce moves on, so old approvals stop counting.

Each signature is bound to the program, the multisig, the nonce, a per-member sequence number, an expiry, the amount and the destination, so it can be used once. The sequence number, not the transaction ID, is what identifies an approval across retries.

The account is never emptied, so it cannot be created again at the same address.

## Measured (LiteSVM, lean-svm 8393f43)

| | |
|---|---|
| Binary | 24,344 bytes |
| Approve | about 475,000 compute units, 2,749-byte v1 transaction |
| Execute | 399 compute units |

## What is checked

- `lean-svm build --certify`: lowering, optimisation and refinement certified. **Read bounds not certified.**
- `approve_needs_mldsa`: a successful approval passed ML-DSA verification.
- `execute_needs_quorum`: a successful transfer had at least `threshold` matching votes, at most one per member.

Not proved: the ML-DSA implementation itself, what the signed message contains, that only `approve` writes a record, and that the stored threshold is 2 or 3 (checked at creation).

## Before real use

- Revoke the program's upgrade authority. It is an Ed25519 key.
- Key accounts and the multisig account keep their rent for good.

## Run

From the repository root, after `npm install` (needs `lake`, install elan):

```
sh multisig/build.sh
node --test multisig/multisig.test.mjs
```

The program reuses `lean/MlDsa.lean` and the key preparation in `lean/Gate.lean`.
