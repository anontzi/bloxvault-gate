# Changelog

## Unreleased

- The executor lists up to 48 accounts (was 24, too few for real Jupiter routes).
- Test that real route shapes fit and go through the vault.
- Lean program (`lean/Gate.lean`, built with lean-svm): checks both signatures and records an approval.
- Proof (`lean/GateProof.lean`): a successful approval passed both checks.
- Executor program in Rust: runs exactly the approved instruction, once.
- SDK and LiteSVM tests for both programs together.
- First files: README, design draft, license.
