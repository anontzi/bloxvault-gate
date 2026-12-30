import Examples.MlDsa
/-! BloxVault Gate, the approving half: no action is approved without both signatures.

Two keys approve every action: the vault key (an Ed25519 key that signs the transaction) and an ML-DSA-44 key.
This program only records the approval in the state account it owns. The executor program (`program/`) holds the
funds and carries out exactly the approved instruction, once.

Instructions, told apart by the number of accounts:
  1   prepare  [state]                 one step of preparing the ML-DSA key; anyone may call it
  2   init     [state signer, owner signer]   data: network u64 | ML-DSA public key (1312)
  2   approve  [state, owner signer]          data: expiry slot u64 | fee u64 | action hash (32) | signature (2420)

The action hash is `sha256(target | n | n x (key, flag) | instruction data)`, checked by the executor. -/
open LeanSVM MlDsa
namespace Gate

/-- "bxgatev1" -/
def MAGIC : UInt64 := 0x3176657461677862
/-- "bxgate01" -/
def DOMAIN : UInt64 := 0x3130657461677862
/-- "gate" -/
def SEED : UInt32 := 0x65746167
def SIZE : UInt64 := 36560
def READY : UInt64 := 22
def ERR_STATE : UInt64 := 2
def ERR_OWNER : UInt64 := 3
def ERR_EXPIRED : UInt64 := 4

/-! State layout: magic 0 | owner 8 | network 40 | nonce 48 | step 56 | public key 64 | prepared key 1376 |
workspace 22944 | message 36344 | approved 36504 | expiry 36512 | fee 36520 | action hash 36528. -/

/-- `zetas[brv8 i] = 1753^i mod q`. -/
@[noinline] def zetas (out x i n : UInt64) : SolanaM Unit := do
  if h : n == 0 then return ()
  else
    let a := ((i &&& 0xF0) >>> 4) ||| ((i &&& 0x0F) <<< 4)
    let b := ((a &&& 0xCC) >>> 2) ||| ((a &&& 0x33) <<< 2)
    let r := ((b &&& 0xAA) >>> 1) ||| ((b &&& 0x55) <<< 1)
    storeU32 (out + (r &&& 255) * 4) 0 x.toUInt32
    zetas out ((x * 1753) % Q) (i + 1) (n - 1)
termination_by n.toNat
decreasing_by exact dec1 n h

/-- `RejNTTPoly`: the next unread byte of the block is at `st`, the number of coefficients so far at `st + 8`. -/
@[noinline] def sample (s out st fuel : UInt64) : SolanaM Unit := do
  if h : fuel == 0 then return ()
  else
    let pos ← loadU64 st 0
    let count ← loadU64 st 8
    if count < 256 then
      if pos >= 168 then
        permute s
        storeU64 st 0 0
      else
        storeU64 st 0 (pos + 3)
        let at_ := s + (pos &&& 255)
        let v := (← loadU8 at_ 0).toUInt64 ||| ((← loadU8 at_ 1).toUInt64 <<< 8)
          ||| (((← loadU8 at_ 2).toUInt64 &&& 0x7F) <<< 16)
        if v < 8380417 then
          storeU32 (out + (count &&& 255) * 4) 0 v.toUInt32
          storeU64 st 8 (count + 1)
    sample s out st (fuel - 1)
termination_by fuel.toNat
decreasing_by exact dec1 fuel h

/-- One polynomial of the matrix: `SHAKE128(rho || s || r)`. -/
@[noinline] def matrixPoly (pk out work k : UInt64) : SolanaM Unit := do
  let s := work
  let st := work + 200
  zero s 25
  copyWords s pk 4
  storeU8 s 32 (k &&& 3).toUInt8
  storeU8 s 33 ((k >>> 2) &&& 3).toUInt8
  storeU8 s 34 0x1F
  storeU8 s 167 0x80
  permute s
  storeU64 st 0 0
  storeU64 st 8 0
  sample s out st 400
  SolanaM.require ((← loadU64 st 8) == 256) ERR_STATE

/-- Ten-bit coefficients, four in five bytes, times `2^13`. -/
@[noinline] def unpackT1 (out src n : UInt64) : SolanaM Unit := do
  if h : n == 0 then return ()
  else
    let v := (← loadU32 src 0).toUInt64 ||| ((← loadU8 src 4).toUInt64 <<< 32)
    storeU32 out 0 (((v &&& 0x3FF) * 8192) % Q).toUInt32
    storeU32 out 4 ((((v >>> 10) &&& 0x3FF) * 8192) % Q).toUInt32
    storeU32 out 8 ((((v >>> 20) &&& 0x3FF) * 8192) % Q).toUInt32
    storeU32 out 12 ((((v >>> 30) &&& 0x3FF) * 8192) % Q).toUInt32
    unpackT1 (out + 16) (src + 5) (n - 1)
termination_by n.toNat
decreasing_by exact dec1 n h

@[noinline] def t1Poly (p r : UInt64) : SolanaM Unit := do
  let key := p + 1376
  let out := key + 16384 + r * 1024
  unpackT1 out (p + 64 + 32 + r * 320) 64
  ntt out (key + 20544)

@[noinline] def hashKey (p : UInt64) : SolanaM Unit := do
  let s := p + 22944
  shake256 s (p + 64) 1312
  copy64 (p + 1376 + 20480) s

/-- Step `step` of preparing the key: zetas, 16 matrix polynomials, 4 of `t1`, then `tr`. -/
@[noinline] def prepareStep (p step : UInt64) : SolanaM Unit := do
  if step == 0 then zetas (p + 1376 + 20544) 1 0 256
  else if step <= 16 then
    let k := (step - 1) &&& 15
    matrixPoly (p + 64) (p + 1376 + k * 1024) (p + 22944) k
  else if step <= 20 then t1Poly p ((step - 17) &&& 3)
  else hashKey p

/-- The state account: ours, writable, of the right size. Returns its data. -/
@[inline] def stateData (state : AccountView) (programId : Ptr) : SolanaM Ptr := do
  SolanaM.require (← AccountView.isWritable state) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr state) programId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen state) == SIZE) Err.invalidAccountData
  return AccountView.dataPtr state

def prepare (input : Ptr) : SolanaM Unit := do
  let (state, _, programId) ← Input.parse1 input
  let p ← stateData state programId
  SolanaM.require ((← loadU64 p 0) == MAGIC) ERR_STATE
  let step ← loadU64 p 56
  SolanaM.require (step < READY) ERR_STATE
  prepareStep p step
  storeU64 p 56 (step + 1)

def init (input : Ptr) : SolanaM Unit := do
  let (state, owner, ix, programId) ← Input.parse2 input
  AccountView.requireNonDup owner
  let p ← stateData state programId
  SolanaM.require ((← loadU64 p 0) == 0) ERR_STATE
  SolanaM.require (← AccountView.isSigner state) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (ix.len == 1320) Err.invalidInstructionData
  copyWords (p + 64) (ix.ptr + 8) 164
  pubkeyCopy (p + 8) (AccountView.keyPtr owner)
  storeU64 p 40 (← loadU64 ix.ptr 0)
  storeU64 p 48 0
  storeU64 p 56 0
  storeU64 p 36504 0
  storeU64 p 0 MAGIC

/-- What ML-DSA signs:
`SHAKE256(domain | network | program | state | nonce | expiry | fee | action hash)`. -/
@[noinline] def order (p programId stateKey expiry body : UInt64) : SolanaM Unit := do
  let msg := p + 36344
  storeU64 msg 0 DOMAIN
  storeU64 msg 8 (← loadU64 p 40)
  pubkeyCopy (msg + 16) programId
  pubkeyCopy (msg + 48) stateKey
  storeU64 msg 80 (← loadU64 p 48)
  storeU64 msg 88 expiry
  storeU64 msg 96 (← loadU64 body 8)
  pubkeyCopy (msg + 104) (body + 16)
  let s := p + 22944
  shake256 s msg 136
  copyWords msg s 4

def approve (input : Ptr) : SolanaM Unit := do
  let (state, owner, ix, programId) ← Input.parse2 input
  AccountView.requireNonDup owner
  let p ← stateData state programId
  SolanaM.require ((← loadU64 p 0) == MAGIC) ERR_STATE
  SolanaM.require ((← loadU64 p 56) == READY) ERR_STATE
  -- first signature: the vault key signed this transaction
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (← pubkeyEq (p + 8) (AccountView.keyPtr owner)) ERR_OWNER
  SolanaM.require (ix.len == 2468) Err.invalidInstructionData
  let expiry ← loadU64 ix.ptr 0
  SolanaM.require ((← getClockSlot) <= expiry) ERR_EXPIRED
  -- second signature: ML-DSA over this exact action
  order p programId (AccountView.keyPtr state) expiry ix.ptr
  verify (p + 1376) (ix.ptr + 48) (p + 36344) (p + 22944)
  storeU64 p 48 ((← loadU64 p 48) + 1)
  storeU64 p 36504 1
  storeU64 p 36512 expiry
  storeU64 p 36520 (← loadU64 ix.ptr 8)
  pubkeyCopy (p + 36528) (ix.ptr + 16)

def entry (input : Ptr) : SolanaM Unit := do
  let count ← Input.numAccounts input
  if count == 1 then prepare input
  else if count == 2 then
    let (_, _, ix, _) ← Input.parse2 input
    if ix.len == 1320 then init input else approve input
  else SolanaM.require false Err.notEnoughAccountKeys

end Gate
