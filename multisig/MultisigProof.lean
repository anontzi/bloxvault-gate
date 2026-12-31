import Examples.Multisig
/-! What a successful approval and a successful transfer imply, checked by the Lean kernel. -/
open LeanSVM MlDsa
namespace Multisig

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

theorem owned_ptr {acc : AccountView} {programId p : Ptr} {size : UInt64} {s t : SvmState}
    (h : owned acc programId size s = .ok p t) : p = AccountView.dataPtr acc := by
  unfold owned at h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  cases h; rfl

theorem member_ptr {key : AccountView} {programId p : Ptr} {network : UInt64} {s t : SvmState}
    (h : member key programId network s = .ok p t) : p = AccountView.dataPtr key := by
  unfold member at h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨q, _, got, h⟩ := bind_ok h
  have := owned_ptr got
  subst this
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  cases h; rfl

theorem scratch_ptr {scratch : AccountView} {programId work : Ptr} {s t : SvmState}
    (h : Gate.scratchData scratch programId s = .ok work t) : work = AccountView.dataPtr scratch := by
  unfold Gate.scratchData at h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  cases h; rfl

/-- **An approval that succeeds passed ML-DSA verification** with the public key of a member key account. -/
theorem approve_needs_mldsa (input : Ptr) (s t : SvmState) (h : approve input s = .ok () t) :
    ∃ (msig key scratch : AccountView) (ix : LeanSVM.ByteSlice) (programId : Ptr) (s₀ : SvmState),
      Input.parse3 input s = .ok (msig, key, scratch, ix, programId) s₀ ∧
      (∃ a b, verify (AccountView.dataPtr key + 64) (AccountView.dataPtr scratch + 13400) (ix.ptr + 48)
        (AccountView.dataPtr scratch + 14424) (AccountView.dataPtr scratch) a = .ok () b) := by
  unfold approve at h
  obtain ⟨⟨msig, key, scratch, ix, programId⟩, s₀, parsed, h⟩ := bind_ok h
  dsimp only at h
  refine ⟨msig, key, scratch, ix, programId, s₀, parsed, ?_⟩
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- instruction length
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- multisig writable
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- multisig owned
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- require magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load network
  obtain ⟨p, _, isMember, h⟩ := bind_ok h
  have := member_ptr isMember
  subst this
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- which member
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- expiry
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- clock
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- not expired
  obtain ⟨work, _, scratched, h⟩ := bind_ok h
  have := scratch_ptr scratched
  subst this
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- message
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- zetas
  obtain ⟨_, _, verified, _⟩ := bind_ok h
  exact ⟨_, _, verified⟩

/-- A record counts as one vote at most. -/
theorem vote_le_one {record want amount dest now r : UInt64} {s t : SvmState}
    (h : vote record want amount dest now s = .ok r t) : r = 0 ∨ r = 1 := by
  unfold vote at h
  obtain ⟨_, _, _, h⟩ := bind_ok h
  split at h
  · cases h; exact .inl rfl
  obtain ⟨_, _, _, h⟩ := bind_ok h
  split at h
  · cases h; exact .inl rfl
  obtain ⟨_, _, _, h⟩ := bind_ok h
  split at h
  · cases h; exact .inl rfl
  obtain ⟨_, _, _, h⟩ := bind_ok h
  split at h
  · cases h; exact .inr rfl
  · cases h; exact .inl rfl

/-- **A transfer that succeeds had at least `threshold` votes**, one record per member, for this amount and this
destination under the current nonce. -/
theorem execute_needs_quorum (input : Ptr) (s t : SvmState) (h : execute input s = .ok () t) :
    ∃ (msig dest : AccountView) (ix : LeanSVM.ByteSlice) (programId : Ptr)
      (amount nonce now threshold v0 v1 v2 : UInt64),
      (∃ a b, Input.parse2 input a = .ok (msig, dest, ix, programId) b) ∧
      (∃ a b, vote (AccountView.dataPtr msig + 128) (nonce + 1) amount (AccountView.keyPtr dest) now a = .ok v0 b) ∧
      (∃ a b, vote (AccountView.dataPtr msig + 192) (nonce + 1) amount (AccountView.keyPtr dest) now a = .ok v1 b) ∧
      (∃ a b, vote (AccountView.dataPtr msig + 256) (nonce + 1) amount (AccountView.keyPtr dest) now a = .ok v2 b) ∧
      (∃ a b, loadU64 (AccountView.dataPtr msig) 8 a = .ok threshold b) ∧
      threshold ≤ v0 + v1 + v2 ∧ (v0 = 0 ∨ v0 = 1) ∧ (v1 = 0 ∨ v1 = 1) ∧ (v2 = 0 ∨ v2 = 1) := by
  unfold execute at h
  obtain ⟨⟨msig, dest, ix, programId⟩, _, parsed, h⟩ := bind_ok h
  dsimp only at h
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- multisig writable
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- destination writable
  obtain ⟨m, _, isOwned, h⟩ := bind_ok h
  have := owned_ptr isOwned
  subst this
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- load magic
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- require magic
  obtain ⟨amount, _, _, h⟩ := bind_ok h
  obtain ⟨_, _, _, h⟩ := bind_ok h          -- amount above zero
  obtain ⟨nonce, _, _, h⟩ := bind_ok h
  obtain ⟨now, _, _, h⟩ := bind_ok h
  obtain ⟨v0, _, h0, h⟩ := bind_ok h
  obtain ⟨v1, _, h1, h⟩ := bind_ok h
  obtain ⟨v2, _, h2, h⟩ := bind_ok h
  obtain ⟨threshold, _, loaded, h⟩ := bind_ok h
  obtain ⟨_, _, quorum, _⟩ := bind_ok h
  have enough := of_decide_eq_true (require_ok quorum).1
  exact ⟨msig, dest, ix, programId, amount, nonce, now, threshold, v0, v1, v2, ⟨_, _, parsed⟩,
    ⟨_, _, h0⟩, ⟨_, _, h1⟩, ⟨_, _, h2⟩, ⟨_, _, loaded⟩, enough, vote_le_one h0, vote_le_one h1, vote_le_one h2⟩

#print axioms approve_needs_mldsa
#print axioms execute_needs_quorum

end Multisig
