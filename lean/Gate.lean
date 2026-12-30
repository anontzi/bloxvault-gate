import Examples.MlDsa
/-! BloxVault Gate, the approving half: no action is approved without both signatures.

Two keys approve every action: the vault key (an Ed25519 key that signs the transaction) and an ML-DSA-44 key.
This program only records the approval in the state account it owns. The executor program (`program/`) holds the
funds and carries out exactly the approved instruction, once.

Instructions, told apart by the number of accounts:
  2   prepare  [state, scratch]                 one step of preparing the ML-DSA key; anyone may call it
  2   init     [state signer, owner signer]   data: network u64 | ML-DSA public key (1312)
  2   approve  [state, owner signer, scratch] data: expiry slot u64 | fee u64 | action hash (32) | signature (2420)

  3   close    [state, owner signer (writable), scratch]  data: expiry slot u64 | signature (2420)

`close` takes the same two signatures and returns the state account's rent to the owner. It can not see what the
executor's authority address still holds, so move every asset out first.

The action hash is `sha256(target | n | n x (key, flag) | instruction data)`, checked by the executor. -/
open LeanSVM MlDsa
namespace Gate

/-- "bxgatev1" -/
def MAGIC : UInt64 := 0x3176657461677862
/-- "bxgate01" -/
def DOMAIN : UInt64 := 0x3130657461677862
/-- "gate" -/
def SEED : UInt32 := 0x65746167
def SIZE : UInt64 := 20664
/-- The scratch account: ML-DSA workspace (13400), zetas (1024) and the message being signed (160). Nothing in it is kept. -/
def SCRATCH : UInt64 := 14584
def READY : UInt64 := 21
def ERR_STATE : UInt64 := 2
def ERR_OWNER : UInt64 := 3
def ERR_EXPIRED : UInt64 := 4
/-- "bxclose1" -/
def CLOSE_DOMAIN : UInt64 := 0x3165736f6c637862
/-- What `magic` holds between a close and the end of its transaction, so nothing else accepts the account. -/
def CLOSED : UInt64 := 1

/-! State layout: magic 0 | owner 8 | network 40 | nonce 48 | step 56 | prepared key 64 | approved 20608 |
expiry 20616 | fee 20624 | action hash 20632. While the key is being prepared, the raw public key lies at 64 (where
the matrix goes last) and its seed `rho` at 20632. -/

/-! The scratch account is not part of any vault: any account this program owns, of `SCRATCH` bytes, and one can
serve every vault. It is zeroed before each use, so what an earlier transaction left in it changes nothing. -/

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

@[noinline] def t1Poly (p scratch r : UInt64) : SolanaM Unit := do
  let zt := scratch + 13400
  zetas zt 1 0 256
  let out := p + 16448 + r * 1024
  unpackT1 out (p + 96 + r * 320) 64
  ntt out zt

@[noinline] def hashKey (p s : UInt64) : SolanaM Unit := do
  shake256 s (p + 64) 1312
  copy64 (p + 20544) s

/-- Step `step` of preparing the key: `tr`, 4 polynomials of `t1`, then the 16 of the matrix, which overwrite the
raw public key. -/
@[noinline] def prepareStep (p scratch step : UInt64) : SolanaM Unit := do
  if step == 0 then hashKey p scratch
  else if step <= 4 then t1Poly p scratch ((step - 1) &&& 3)
  else
    let k := (step - 5) &&& 15
    matrixPoly (p + 20632) (p + 64 + k * 1024) scratch k

/-- The state account: ours, writable, of the right size. Returns its data. -/
@[inline] def stateData (state : AccountView) (programId : Ptr) : SolanaM Ptr := do
  SolanaM.require (← AccountView.isWritable state) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr state) programId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen state) == SIZE) Err.invalidAccountData
  return AccountView.dataPtr state

/-- The scratch account, zeroed: ours, writable, of the right size. Returns its data. -/
@[inline] def scratchData (scratch : AccountView) (programId : Ptr) : SolanaM Ptr := do
  AccountView.requireNonDup scratch
  SolanaM.require (← AccountView.isWritable scratch) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr scratch) programId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen scratch) == SCRATCH) Err.invalidAccountData
  zero (AccountView.dataPtr scratch) 1823
  return AccountView.dataPtr scratch

def prepare (input : Ptr) : SolanaM Unit := do
  let (state, scratch, ix, programId) ← Input.parse2 input
  SolanaM.require (ix.len == 0) Err.invalidInstructionData
  let p ← stateData state programId
  SolanaM.require ((← loadU64 p 0) == MAGIC) ERR_STATE
  let step ← loadU64 p 56
  SolanaM.require (step < READY) ERR_STATE
  let work ← scratchData scratch programId
  prepareStep p work step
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
  copyWords (p + 20632) (ix.ptr + 8) 4
  pubkeyCopy (p + 8) (AccountView.keyPtr owner)
  storeU64 p 40 (← loadU64 ix.ptr 0)
  storeU64 p 48 0
  storeU64 p 56 0
  storeU64 p 20608 0
  storeU64 p 0 MAGIC

/-- What ML-DSA signs:
`SHAKE256(domain | network | program | state | nonce | expiry | fee | action hash)`. -/
@[noinline] def order (p scratch programId stateKey expiry body : UInt64) : SolanaM Unit := do
  let msg := scratch + 14424
  storeU64 msg 0 DOMAIN
  storeU64 msg 8 (← loadU64 p 40)
  pubkeyCopy (msg + 16) programId
  pubkeyCopy (msg + 48) stateKey
  storeU64 msg 80 (← loadU64 p 48)
  storeU64 msg 88 expiry
  storeU64 msg 96 (← loadU64 body 8)
  pubkeyCopy (msg + 104) (body + 16)
  shake256 scratch msg 136
  copyWords msg scratch 4

def approve (input : Ptr) : SolanaM Unit := do
  let (state, owner, scratch, ix, programId) ← Input.parse3 input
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
  let work ← scratchData scratch programId
  order p work programId (AccountView.keyPtr state) expiry ix.ptr
  zetas (work + 13400) 1 0 256
  verify (p + 64) (work + 13400) (ix.ptr + 48) (work + 14424) work
  storeU64 p 48 ((← loadU64 p 48) + 1)
  storeU64 p 20608 1
  storeU64 p 20616 expiry
  storeU64 p 20624 (← loadU64 ix.ptr 8)
  pubkeyCopy (p + 20632) (ix.ptr + 16)

/-- What ML-DSA signs to close: `SHAKE256("bxclose1" | network | program | state | nonce | expiry)`. -/
@[noinline] def closeOrder (p scratch programId stateKey expiry : UInt64) : SolanaM Unit := do
  let msg := scratch + 14424
  storeU64 msg 0 CLOSE_DOMAIN
  storeU64 msg 8 (← loadU64 p 40)
  pubkeyCopy (msg + 16) programId
  pubkeyCopy (msg + 48) stateKey
  storeU64 msg 80 (← loadU64 p 48)
  storeU64 msg 88 expiry
  shake256 scratch msg 96
  copyWords msg scratch 4

def close (input : Ptr) : SolanaM Unit := do
  let (state, owner, scratch, ix, programId) ← Input.parse3 input
  AccountView.requireNonDup owner
  SolanaM.require (← AccountView.isWritable owner) Err.invalidAccountData
  let p ← stateData state programId
  SolanaM.require ((← loadU64 p 0) == MAGIC) ERR_STATE
  SolanaM.require ((← loadU64 p 56) == READY) ERR_STATE
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (← pubkeyEq (p + 8) (AccountView.keyPtr owner)) ERR_OWNER
  SolanaM.require (ix.len == 2428) Err.invalidInstructionData
  let expiry ← loadU64 ix.ptr 0
  SolanaM.require ((← getClockSlot) <= expiry) ERR_EXPIRED
  let work ← scratchData scratch programId
  closeOrder p work programId (AccountView.keyPtr state) expiry
  zetas (work + 13400) 1 0 256
  verify (p + 64) (work + 13400) (ix.ptr + 8) (work + 14424) work
  storeU64 p 0 CLOSED
  let rent ← AccountView.lamports state
  let held ← AccountView.lamports owner
  AccountView.setLamports owner (held + rent)
  AccountView.setLamports state 0

def entry (input : Ptr) : SolanaM Unit := do
  let count ← Input.numAccounts input
  if count == 2 then
    let (_, _, ix, _) ← Input.parse2 input
    if ix.len == 1320 then init input else prepare input
  else if count == 3 then
    let (_, _, _, ix, _) ← Input.parse3 input
    if ix.len == 2428 then close input else approve input
  else SolanaM.require false Err.notEnoughAccountKeys

end Gate
