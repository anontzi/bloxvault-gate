#!/bin/sh
# Builds the multisig with lean-svm and checks the theorems. Needs git and `lake` (install elan).
set -eu
cd "$(dirname "$0")"
here=$PWD
rev=8393f43f591e5caf7a0b4e68725d0d231bc7bc44
svm=${LEAN_SVM_DIR:-$here/.lean-svm}
[ -d "$svm" ] || git clone https://github.com/aeyakovenko/lean-svm "$svm"
git -C "$svm" checkout -q "$rev"
cp ../lean/MlDsa.lean ../lean/Gate.lean Multisig.lean MultisigProof.lean "$svm/Examples/"
mkdir -p build
cd "$svm"
lake build lean-svm Examples.Multisig
lake build Examples.MultisigProof > "$here/build/proof.log" 2>&1 || { cat "$here/build/proof.log"; exit 1; }
grep "'Multisig\..*depends on axioms" "$here/build/proof.log"
export LEAN_PATH=.lake/build/lib/lean
.lake/build/bin/lean-svm build Examples.Multisig Multisig.entry -o "$here/build/multisig.so" --certify
