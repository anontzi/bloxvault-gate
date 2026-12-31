# lean-svm-jit: replay check keyed on the message hash

`lean-svm-jit` rejects a replay only if it has seen the same first signature. Agave keys this on the message hash, so a second valid signature over the same message runs again in `lean-svm-jit` (and in litesvm 0.18.2) but not on Agave.

`fix.patch` keys the history on a hash of the message and adds `tests/replay_key.rs`.

```
git clone https://github.com/aeyakovenko/lean-svm-jit
cd lean-svm-jit
git checkout 7483e1ca7daec56d0c58e12fd6ff519b29aa38f5
git apply /path/to/fix.patch
cd crates/lean-svm-jit
cargo test --release --test replay_key -- --nocapture
```

With the patch:

```
lean-svm-jit: first signature: Ok (recipient Some(1000000000))
lean-svm-jit: second signature: AlreadyProcessed (recipient Some(1000000000))
litesvm 0.18.2: first signature: Ok (recipient Some(1000000000))
litesvm 0.18.2: second signature: Ok (recipient Some(2000000000))
```

`transaction_checks` and `transaction_effects` still pass. The rest of the test suite was not run.
