//! BloxVault Gate, the executing half (experiment: not audited, not deployed).
//!
//! The Lean program (`lean/Gate.lean`) checks the vault key and the ML-DSA-44 signature and records an approval in
//! a state account it owns. This program holds the funds and carries out exactly the approved instruction, once,
//! signing as the authority `["gate", state]`. It verifies no signature itself: it trusts only that record.
//!
//! Instructions
//! - 0 open     [payer (signer, writable), state, done (writable), system program]
//! - 1 execute  [relayer (signer, writable), state, done (writable), authority (writable), system program,
//!               target program, then the accounts of the inner instruction, in its own order]
//!              data: 1 | n u8 | n flag bytes (1 signer, 2 writable) | inner data

#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    cpi::slice_invoke_signed,
    instruction::{AccountMeta, Instruction, Seed, Signer},
    no_allocator, nostd_panic_handler, program_entrypoint,
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, Transfer};

program_entrypoint!(process, 64);
no_allocator!();
nostd_panic_handler!();

/// The Lean program whose approvals are obeyed. Fixed when this program is built.
pub const LEAN_PROGRAM: Pubkey = pinocchio_pubkey::from_str(env!("GATE_LEAN_ID"));
/// The most accounts an inner instruction can list. Real Jupiter routes asked with `maxAccounts=20` list 26 to 28.
pub const MAX_INNER: usize = 48;
const SIGNER: u8 = 1;
const WRITABLE: u8 = 2;

/// Layout of the Lean state account (`lean/Gate.lean`).
const STATE_LEN: usize = 36560;
const MAGIC: u64 = 0x3176657461677862;
const NONCE: usize = 48;
const APPROVED: usize = 36504;
const EXPIRY: usize = 36512;
const FEE: usize = 36520;
const ACTION: usize = 36528;
/// The `done` account: the last approval number carried out.
const DONE_LEN: usize = 8;

#[repr(u32)]
enum Fail {
    BadInstruction = 1,
    BadAccounts,
    NotAState,
    NotApproved,
    AlreadyDone,
    Expired,
    WrongAction,
    WrongTarget,
}
impl From<Fail> for ProgramError {
    fn from(f: Fail) -> Self {
        ProgramError::Custom(f as u32)
    }
}

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match data.split_first() {
        Some((0, [])) => open(program_id, accounts),
        Some((1, rest)) => execute(program_id, accounts, rest),
        _ => Err(Fail::BadInstruction.into()),
    }
}

fn check_state(state: &AccountInfo) -> ProgramResult {
    if !state.is_owned_by(&LEAN_PROGRAM) || state.data_len() != STATE_LEN || u64_at(&state.try_borrow_data()?, 0) != MAGIC {
        return Err(Fail::NotAState.into());
    }
    Ok(())
}

/// Make the `done` account of a state. Anyone can pay for it.
fn open(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [payer, state, done, _system, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    check_state(state)?;
    let (address, bump) = find_program_address(&[b"done", state.key()], program_id);
    if done.key() != &address || done.is_owned_by(program_id) {
        return Err(Fail::BadAccounts.into());
    }
    let bump = [bump];
    let seeds = [Seed::from(b"done"), Seed::from(state.key()), Seed::from(&bump)];
    let short = Rent::get()?.minimum_balance(DONE_LEN).saturating_sub(done.lamports());
    if short > 0 {
        Transfer { from: payer, to: done, lamports: short }.invoke()?;
    }
    Allocate { account: done, space: DONE_LEN as u64 }.invoke_signed(&[Signer::from(&seeds)])?;
    Assign { account: done, owner: program_id }.invoke_signed(&[Signer::from(&seeds)])
}

fn execute(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [relayer, state, done, authority, system, target, inner @ ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    let Some((&n, rest)) = data.split_first() else { return Err(Fail::BadInstruction.into()) };
    let n = n as usize;
    if n > MAX_INNER || inner.len() != n || rest.len() < n {
        return Err(Fail::BadInstruction.into());
    }
    let (flags, inner_data) = rest.split_at(n);
    if !relayer.is_signer() || !relayer.is_writable() || system.key() != &pinocchio_system::ID {
        return Err(Fail::BadAccounts.into());
    }
    check_state(state)?;

    let (address, bump) = find_program_address(&[b"gate", state.key()], program_id);
    if authority.key() != &address {
        return Err(Fail::BadAccounts.into());
    }
    let (done_address, _) = find_program_address(&[b"done", state.key()], program_id);
    if done.key() != &done_address || !done.is_owned_by(program_id) || done.data_len() != DONE_LEN {
        return Err(Fail::BadAccounts.into());
    }
    // Never itself: the instruction must not be able to start another action.
    if target.key() == program_id {
        return Err(Fail::WrongTarget.into());
    }

    // The signed hash covers the inner instruction exactly: its program, accounts, flags and data.
    let count = [n as u8];
    let mut parts: [&[u8]; 3 + 2 * MAX_INNER] = [&[]; 3 + 2 * MAX_INNER];
    parts[0] = target.key();
    parts[1] = &count;
    for i in 0..n {
        // The relayer only pays: an approved instruction can not spend the relayer's signature.
        if inner[i].key() == relayer.key() {
            return Err(Fail::BadAccounts.into());
        }
        parts[2 + 2 * i] = inner[i].key().as_ref();
        parts[3 + 2 * i] = &flags[i..i + 1];
    }
    parts[2 + 2 * n] = inner_data;
    let mut action = [0u8; 32];
    sha256_parts(&parts[..3 + 2 * n], &mut action);

    let fee;
    {
        let record = state.try_borrow_data()?;
        if u64_at(&record, APPROVED) != 1 {
            return Err(Fail::NotApproved.into());
        }
        let number = u64_at(&record, NONCE);
        let mut last = done.try_borrow_mut_data()?;
        if number <= u64_at(&last, 0) {
            return Err(Fail::AlreadyDone.into());
        }
        if Clock::get()?.slot > u64_at(&record, EXPIRY) {
            return Err(Fail::Expired.into());
        }
        if action != record[ACTION..ACTION + 32] {
            return Err(Fail::WrongAction.into());
        }
        fee = u64_at(&record, FEE);
        // Used up before anything else runs.
        last.copy_from_slice(&number.to_le_bytes());
    }

    let mut metas: [core::mem::MaybeUninit<AccountMeta>; MAX_INNER] = [const { core::mem::MaybeUninit::uninit() }; MAX_INNER];
    let mut infos: [&AccountInfo; MAX_INNER] = [authority; MAX_INNER];
    for i in 0..n {
        metas[i].write(AccountMeta::new(inner[i].key(), flags[i] & WRITABLE != 0, flags[i] & SIGNER != 0));
        infos[i] = &inner[i];
    }
    // SAFETY: the first n entries were written just above.
    let metas = unsafe { core::slice::from_raw_parts(metas.as_ptr() as *const AccountMeta, n) };
    let bump = [bump];
    let seeds = [Seed::from(b"gate"), Seed::from(state.key()), Seed::from(&bump)];
    slice_invoke_signed(&Instruction { program_id: target.key(), data: inner_data, accounts: metas }, &infos[..n], &[Signer::from(&seeds)])?;

    if fee > 0 {
        Transfer { from: authority, to: relayer, lamports: fee }.invoke_signed(&[Signer::from(&seeds)])?;
    }
    Ok(())
}

fn u64_at(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

#[cfg(target_os = "solana")]
fn sha256_parts(parts: &[&[u8]], out: &mut [u8]) {
    unsafe { pinocchio::syscalls::sol_sha256(parts.as_ptr() as *const u8, parts.len() as u64, out.as_mut_ptr()) };
}
#[cfg(not(target_os = "solana"))]
fn sha256_parts(_: &[&[u8]], _: &mut [u8]) {
    unimplemented!("only on chain")
}
