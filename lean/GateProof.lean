import Examples.Gate
/-! What a successful approval implies, proved by the Lean kernel about the program in `Gate`. -/
open LeanSVM MlDsa
namespace Gate

theorem bind_ok {α β} {m : SolanaM α} {f : α → SolanaM β} {s t : SvmState} {b : β}
    (h : (m >>= f) s = .ok b t) : ∃ a s', m s = .ok a s' ∧ f a s' = .ok b t := by
  change SolanaM.bind m f s = .ok b t at h
  unfold SolanaM.bind at h
  cases hm : m s with
  | ok a s' => rw [hm] at h; exact ⟨a, s', rfl, h⟩
  | err c s' => rw [hm] at h; cases h

theorem require_ok {c : Bool} {code : UInt64} {s t : SvmState}
    (h : SolanaM.require c code s = .ok () t) : c = true ∧ t = s := by
  unfold SolanaM.require at h
  cases c
  · cases h
  · exact ⟨rfl, by cases h; rfl⟩

theorem scratch_ptr {scratch : AccountView} {programId work : Ptr} {s t : SvmState}
    (h : scratchData scratch programId s = .ok work t) : work = AccountView.dataPtr scratch := by
  unfold scratchData at h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  cases h; rfl

/-- **An approval that succeeds passed both checks.** The second account signed the transaction and is the vault
key the state stores, and ML-DSA verification returned success over the state's message buffer.

Not stated here: what `order` puts in that buffer, that `init` and `prepare` never mark anything approved, and
anything about the executor program, which is Rust and not proven. -/
theorem approve_needs_both (input : Ptr) (s t : SvmState) (h : approve input s = .ok () t) :
    ∃ (state owner scratch : AccountView) (ix : LeanSVM.ByteSlice) (programId : Ptr) (s₀ : SvmState),
      Input.parse3 input s = .ok (state, owner, scratch, ix, programId) s₀ ∧
      (∃ a b, AccountView.isSigner owner a = .ok true b) ∧
      (∃ a b, pubkeyEq (AccountView.dataPtr state + 8) (AccountView.keyPtr owner) a = .ok true b) ∧
      (∃ a b, verify (AccountView.dataPtr state + 64) (AccountView.dataPtr scratch + 13400) (ix.ptr + 48)
        (AccountView.dataPtr scratch + 14424) (AccountView.dataPtr scratch) a = .ok () b) := by
  unfold approve at h
  obtain ⟨⟨state, owner, scratch, ix, programId⟩, s₀, parsed, h⟩ := bind_ok h
  dsimp only at h
  refine ⟨state, owner, scratch, ix, programId, s₀, parsed, ?_⟩
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- owner is not a duplicate
  obtain ⟨p, _, data, h⟩ := bind_ok h       -- the state account's data
  have isData : p = AccountView.dataPtr state := by
    unfold stateData at data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    cases data; rfl
  subst isData
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- require magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load step
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- require ready
  obtain ⟨signed, _, isSigned, h⟩ := bind_ok h
  obtain ⟨_, _, sigReq, h⟩ := bind_ok h
  obtain ⟨same, _, isOwner, h⟩ := bind_ok h
  obtain ⟨_, _, ownReq, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- instruction length
  obtain ⟨expiry, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- clock
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- not expired
  obtain ⟨work, _, scratched, h⟩ := bind_ok h  -- the scratch account, zeroed
  have isScratch : work = AccountView.dataPtr scratch := scratch_ptr scratched
  subst isScratch
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- build the message
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- zetas
  obtain ⟨_, _, verified, h⟩ := bind_ok h
  have hs := (require_ok sigReq).1
  have ho := (require_ok ownReq).1
  subst hs ho
  exact ⟨⟨_, _, isSigned⟩, ⟨_, _, isOwner⟩, ⟨_, _, verified⟩⟩

/-- **A close that succeeds passed both checks.** Same two checks as `approve`, over the close message. -/
theorem close_needs_both (input : Ptr) (s t : SvmState) (h : close input s = .ok () t) :
    ∃ (state owner scratch : AccountView) (ix : LeanSVM.ByteSlice) (programId : Ptr) (s₀ : SvmState),
      Input.parse3 input s = .ok (state, owner, scratch, ix, programId) s₀ ∧
      (∃ a b, AccountView.isSigner owner a = .ok true b) ∧
      (∃ a b, pubkeyEq (AccountView.dataPtr state + 8) (AccountView.keyPtr owner) a = .ok true b) ∧
      (∃ a b, verify (AccountView.dataPtr state + 64) (AccountView.dataPtr scratch + 13400) (ix.ptr + 8)
        (AccountView.dataPtr scratch + 14424) (AccountView.dataPtr scratch) a = .ok () b) := by
  unfold close at h
  obtain ⟨⟨state, owner, scratch, ix, programId⟩, s₀, parsed, h⟩ := bind_ok h
  dsimp only at h
  refine ⟨state, owner, scratch, ix, programId, s₀, parsed, ?_⟩
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- owner is not a duplicate
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- owner writable
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨p, _, data, h⟩ := bind_ok h       -- the state account's data
  have isData : p = AccountView.dataPtr state := by
    unfold stateData at data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    obtain ⟨_, _, _, data⟩ := bind_ok data
    cases data; rfl
  subst isData
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- require magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load step
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- require ready
  obtain ⟨signed, _, isSigned, h⟩ := bind_ok h
  obtain ⟨_, _, sigReq, h⟩ := bind_ok h
  obtain ⟨same, _, isOwner, h⟩ := bind_ok h
  obtain ⟨_, _, ownReq, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- instruction length
  obtain ⟨expiry, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- clock
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- not expired
  obtain ⟨work, _, scratched, h⟩ := bind_ok h  -- the scratch account, zeroed
  have isScratch : work = AccountView.dataPtr scratch := scratch_ptr scratched
  subst isScratch
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- build the message
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- zetas
  obtain ⟨_, _, verified, h⟩ := bind_ok h
  have hs := (require_ok sigReq).1
  have ho := (require_ok ownReq).1
  subst hs ho
  exact ⟨⟨_, _, isSigned⟩, ⟨_, _, isOwner⟩, ⟨_, _, verified⟩⟩

#print axioms approve_needs_both
#print axioms close_needs_both

end Gate
