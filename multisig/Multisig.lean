import Examples.Gate
/-! A 2-of-3 (or 3-of-3) SOL multisig whose members are ML-DSA-44 keys.

No Ed25519 key can move the funds. A normal wallet only pays fees. The lamports sit in an account this program
owns, and the only instruction that takes lamports out needs enough ML-DSA approvals of the same transfer.

Instructions, told apart by the number of accounts and the data length:
  2 accounts, 0 bytes      prepare  [key, scratch]          one step of preparing a member key; anyone may call it
  2 accounts, 1320 bytes   initKey  [key signer, any]       network u64 | ML-DSA public key (1312)
  2 accounts, 8 bytes      execute  [multisig, destination] amount u64; anyone may call it
  3 accounts, 2468 bytes   approve  [multisig, key, scratch] expiry u64 | amount u64 | destination (32) | signature (2420)
  4 accounts, 16 bytes     create   [multisig signer, key, key, key] threshold u64 | network u64

A multisig account is never emptied, so it cannot be made again at the same address and old signatures replayed. -/
open LeanSVM MlDsa
namespace Multisig

/-- "bxmkey01" -/
def KEYMAGIC : UInt64 := 0x313079656b6d7862
/-- "bxmsig01", the account tag -/
def MSIGMAGIC : UInt64 := 0x31306769736d7862
/-- "bxmsgn01", the signing domain -/
def DOMAIN : UInt64 := 0x31306e67736d7862
def SIZE : UInt64 := 320
def ERR_STATE : UInt64 := 2
def ERR_KEY : UInt64 := 3
def ERR_EXPIRED : UInt64 := 4
def ERR_QUORUM : UInt64 := 5
def ERR_AMOUNT : UInt64 := 6

/-! Member key account: same size and prepared-key layout as `Gate`'s state account.
Multisig account: magic 0 | threshold 8 | network 16 | nonce 24 | keys 32, 64, 96 | records 128, 192, 256.
A record: sequence 0 | nonce + 1 (0: none) 8 | expiry 16 | amount 24 | destination 32. -/

@[inline] def owned (acc : AccountView) (programId : Ptr) (size : UInt64) : SolanaM Ptr := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr acc) programId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen acc) == size) Err.invalidAccountData
  return AccountView.dataPtr acc

@[inline] def writable (acc : AccountView) : SolanaM Unit := do
  AccountView.requireNonDup acc
  SolanaM.require (← AccountView.isWritable acc) Err.invalidAccountData

def prepare (input : Ptr) : SolanaM Unit := do
  let (key, scratch, ix, programId) ← Input.parse2 input
  SolanaM.require (ix.len == 0) Err.invalidInstructionData
  writable key
  let p ← owned key programId Gate.SIZE
  SolanaM.require ((← loadU64 p 0) == KEYMAGIC) ERR_STATE
  let step ← loadU64 p 56
  SolanaM.require (step < Gate.READY) ERR_STATE
  let work ← Gate.scratchData scratch programId
  Gate.prepareStep p work step
  storeU64 p 56 (step + 1)

def initKey (input : Ptr) : SolanaM Unit := do
  let (key, _, ix, programId) ← Input.parse2 input
  writable key
  let p ← owned key programId Gate.SIZE
  SolanaM.require ((← loadU64 p 0) == 0) ERR_STATE
  SolanaM.require (← AccountView.isSigner key) Err.missingRequiredSignature
  copyWords (p + 64) (ix.ptr + 8) 164
  copyWords (p + 20632) (ix.ptr + 8) 4
  storeU64 p 40 (← loadU64 ix.ptr 0)
  storeU64 p 56 0
  storeU64 p 0 KEYMAGIC

/-- A prepared member key. Returns its data; `tr`, the hash of the public key, lies at 20544. -/
@[inline] def member (key : AccountView) (programId : Ptr) (network : UInt64) : SolanaM Ptr := do
  AccountView.requireNonDup key
  let p ← owned key programId Gate.SIZE
  SolanaM.require ((← loadU64 p 0) == KEYMAGIC) ERR_KEY
  SolanaM.require ((← loadU64 p 56) == Gate.READY) ERR_KEY
  SolanaM.require ((← loadU64 p 40) == network) ERR_KEY
  return p

def create (input : Ptr) : SolanaM Unit := do
  let (msig, k0, k1, k2, ix, programId) ← Input.parse4 input
  SolanaM.require (ix.len == 16) Err.invalidInstructionData
  writable msig
  let m ← owned msig programId SIZE
  SolanaM.require ((← loadU64 m 0) == 0) ERR_STATE
  SolanaM.require (← AccountView.isSigner msig) Err.missingRequiredSignature
  let threshold ← loadU64 ix.ptr 0
  SolanaM.require (2 <= threshold) ERR_STATE
  SolanaM.require (threshold <= 3) ERR_STATE
  let network ← loadU64 ix.ptr 8
  let p0 ← member k0 programId network
  let p1 ← member k1 programId network
  let p2 ← member k2 programId network
  -- three different public keys, so one signer can not count twice
  SolanaM.require (!(← pubkeyEq (p0 + 20544) (p1 + 20544))) ERR_KEY
  SolanaM.require (!(← pubkeyEq (p0 + 20544) (p2 + 20544))) ERR_KEY
  SolanaM.require (!(← pubkeyEq (p1 + 20544) (p2 + 20544))) ERR_KEY
  storeU64 m 8 threshold
  storeU64 m 16 network
  storeU64 m 24 0
  pubkeyCopy (m + 32) (AccountView.keyPtr k0)
  pubkeyCopy (m + 64) (AccountView.keyPtr k1)
  pubkeyCopy (m + 96) (AccountView.keyPtr k2)
  storeU64 m 0 MSIGMAGIC

/-- What a member signs:
`SHAKE256(domain | network | program | multisig | nonce | sequence | expiry | amount | destination)`. -/
@[noinline] def order (m scratch programId msigKey record body : UInt64) : SolanaM Unit := do
  let msg := scratch + 14424
  storeU64 msg 0 DOMAIN
  storeU64 msg 8 (← loadU64 m 16)
  pubkeyCopy (msg + 16) programId
  pubkeyCopy (msg + 48) msigKey
  storeU64 msg 80 (← loadU64 m 24)
  storeU64 msg 88 (← loadU64 record 0)
  storeU64 msg 96 (← loadU64 body 0)
  storeU64 msg 104 (← loadU64 body 8)
  pubkeyCopy (msg + 112) (body + 16)
  shake256 scratch msg 144
  copyWords msg scratch 4

/-- Which of the three members this key account is. -/
@[noinline] def slotOf (m keyKey : UInt64) : SolanaM UInt64 := do
  if (← pubkeyEq (m + 32) keyKey) then return 0
  else if (← pubkeyEq (m + 64) keyKey) then return 1
  else do
    SolanaM.require (← pubkeyEq (m + 96) keyKey) ERR_KEY
    return 2

def approve (input : Ptr) : SolanaM Unit := do
  let (msig, key, scratch, ix, programId) ← Input.parse3 input
  SolanaM.require (ix.len == 2468) Err.invalidInstructionData
  writable msig
  let m ← owned msig programId SIZE
  SolanaM.require ((← loadU64 m 0) == MSIGMAGIC) ERR_STATE
  let p ← member key programId (← loadU64 m 16)
  let slot ← slotOf m (AccountView.keyPtr key)
  let record := m + 128 + (slot &&& 3) * 64
  let expiry ← loadU64 ix.ptr 0
  SolanaM.require ((← getClockSlot) <= expiry) ERR_EXPIRED
  let work ← Gate.scratchData scratch programId
  order m work programId (AccountView.keyPtr msig) record ix.ptr
  Gate.zetas (work + 13400) 1 0 256
  verify (p + 64) (work + 13400) (ix.ptr + 48) (work + 14424) work
  -- one signature, one use
  storeU64 record 0 ((← loadU64 record 0) + 1)
  storeU64 record 8 ((← loadU64 m 24) + 1)
  storeU64 record 16 expiry
  storeU64 record 24 (← loadU64 ix.ptr 8)
  pubkeyCopy (record + 32) (ix.ptr + 16)

/-- 1 if this record approves exactly this transfer now. -/
@[noinline] def vote (record want amount dest now : UInt64) : SolanaM UInt64 := do
  if (← loadU64 record 8) != want then return 0
  else if (← loadU64 record 24) != amount then return 0
  else if (← loadU64 record 16) < now then return 0
  else if (← pubkeyEq (record + 32) dest) then return 1
  else return 0

def execute (input : Ptr) : SolanaM Unit := do
  let (msig, dest, ix, programId) ← Input.parse2 input
  writable msig
  writable dest
  let m ← owned msig programId SIZE
  SolanaM.require ((← loadU64 m 0) == MSIGMAGIC) ERR_STATE
  let amount ← loadU64 ix.ptr 0
  SolanaM.require (0 < amount) ERR_AMOUNT
  let nonce ← loadU64 m 24
  let now ← getClockSlot
  let to := AccountView.keyPtr dest
  let v0 ← vote (m + 128) (nonce + 1) amount to now
  let v1 ← vote (m + 192) (nonce + 1) amount to now
  let v2 ← vote (m + 256) (nonce + 1) amount to now
  SolanaM.require ((← loadU64 m 8) <= v0 + v1 + v2) ERR_QUORUM
  let held ← AccountView.lamports msig
  SolanaM.require (amount < held) ERR_AMOUNT
  let there ← AccountView.lamports dest
  storeU64 m 24 (nonce + 1)
  AccountView.setLamports msig (held - amount)
  AccountView.setLamports dest (there + amount)

def entry (input : Ptr) : SolanaM Unit := do
  let count ← Input.numAccounts input
  if count == 2 then
    let (_, _, ix, _) ← Input.parse2 input
    if ix.len == 0 then prepare input
    else if ix.len == 8 then execute input
    else do
      SolanaM.require (ix.len == 1320) Err.invalidInstructionData
      initKey input
  else if count == 3 then approve input
  else do
    SolanaM.require (count == 4) Err.notEnoughAccountKeys
    create input

end Multisig
