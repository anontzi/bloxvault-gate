# Third-party code

`ml-dsa-fv/mldsa44.hex` is `MlDsaOpt/44/opt.hex` from [eth-act/ml-dsa-fv](https://github.com/eth-act/ml-dsa-fv) at commit `2483b01` (Apache-2.0, see `ml-dsa-fv/LICENSE`), copied unchanged. It is the runtime code of an ML-DSA-44 verifier. Upstream proves in Lean 4 that these bytes compute FIPS 204 `ML-DSA.Verify` with an empty context. `test/verifier-vectors.txt` is `vectors/calldata.txt` from the same commit.

Rechecked here on 2026-12-31: `lake build MlDsaOpt44` succeeded, the four final theorems depend only on `propext`, `Classical.choice` and `Quot.sound`, and the proven bytes are identical to this file (24,089 bytes). The theorems are stated for an Osaka frame under the upstream EVM semantics.

A proof about the verifier is not an audit, and it says nothing about the vault.
