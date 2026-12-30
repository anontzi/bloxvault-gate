#!/bin/sh
# Builds the gate with lean-svm and checks the theorems. Needs git and `lake` (install elan).
set -eu
cd "$(dirname "$0")"
here=$PWD
rev=8393f43f591e5caf7a0b4e68725d0d231bc7bc44
svm=${LEAN_SVM_DIR:-$here/.lean-svm}
[ -d "$svm" ] || git clone https://github.com/aeyakovenko/lean-svm "$svm"
git -C "$svm" checkout -q "$rev"
cp MlDsa.lean Gate.lean "$svm/Examples/"
[ -f GateProof.lean ] && cp GateProof.lean "$svm/Examples/"
mkdir -p build
cd "$svm"
lake build lean-svm Examples.MlDsa Examples.Gate
if [ -f "$here/GateProof.lean" ]; then
  lake build Examples.GateProof > "$here/build/proof.log" 2>&1 || { cat "$here/build/proof.log"; exit 1; }
  grep "depends on axioms" "$here/build/proof.log"
fi
export LEAN_PATH=.lake/build/lib/lean
.lake/build/bin/lean-svm build Examples.Gate Gate.entry -o "$here/build/gate.so" --certify
