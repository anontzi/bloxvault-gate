//! BloxVault Gate, the executing half (experiment: not audited, not deployed).
//!
//! The Lean program (`lean/Gate.lean`) checks the vault key and the ML-DSA-44 signature and records an approval in
//! a state account it owns. This program holds the funds and carries out exactly the approved instruction, once,
//! signing as the authority `["gate", state]`. It verifies no signature itself: it trusts only that record.
//!
//! Burn: every executed order burns 69 of one token (BBLX) from the authority's token account, before the inner
//! instruction. The mint is fixed when the program is built. A vault holding less than that can not run an order
//! until more is sent to it.
//!
//! Instructions
//! - 0 open     [payer (signer, writable), state, done (writable), system program]
//! - 1 execute  [relayer (signer, writable), state, done (writable), authority (writable), system program,
//!               target program, burn token account (writable), burn mint (writable), its token program,
//!               then the accounts of the inner instruction, in its own order]
//!              data: 1 | wrap u64 | unwrap u8 | k u8 | k x (account index u8, floor u64) | n u8
//!                    | n flag bytes (1 signer, 2 writable) | inner data
//!              When wrap > 0 or unwrap = 1, two accounts come before the inner ones: the authority's wrapped SOL
//!              token account (writable) and the Token program.
//!
//! Native SOL: `wrap` lamports move from the authority into its wrapped SOL account before the instruction, and
//! `unwrap` closes that account into the authority after it. Both are part of the signed action.
//!
//! Floors: the signer can require that after the instruction a token account of the authority (or a SOL balance)
//! still holds at least a given amount. The check is the guard program, written in Lean (`lean/Guard.lean`): the
//! executor calls it once per floor, and if it fails the whole transaction fails. When k > 0 the guard program
//! comes after the inner accounts.

#![no_std]

use pinocchio::{
    account_info::AccountInfo,
    cpi::{slice_invoke, slice_invoke_signed},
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
/// The Lean balance guard the floors are checked by. Fixed when this program is built.
pub const GUARD_PROGRAM: Pubkey = pinocchio_pubkey::from_str(env!("GATE_GUARD_ID"));
/// The token every order burns. Fixed when this program is built.
pub const BURN_MINT: Pubkey = pinocchio_pubkey::from_str(env!("GATE_BURN_MINT"));
/// How many whole tokens each order burns.
pub const BURN_TOKENS: u64 = 69;
/// The most accounts an inner instruction can list. Real Jupiter routes asked with `maxAccounts=20` list 26 to 28.
pub const MAX_INNER: usize = 48;
const TOKEN_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL: Pubkey = pinocchio_pubkey::pubkey!("So11111111111111111111111111111111111111112");
/// The most floors one action can carry.
pub const MAX_FLOORS: usize = 4;
const SIGNER: u8 = 1;
const WRITABLE: u8 = 2;

/// Layout of the Lean state account (`lean/Gate.lean`).
const STATE_LEN: usize = 20664;
const MAGIC: u64 = 0x3176657461677862;
const NONCE: usize = 48;
const APPROVED: usize = 20608;
const EXPIRY: usize = 20616;
const FEE: usize = 20624;
const ACTION: usize = 20632;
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
    let [relayer, state, done, authority, system, target, burn_from, burn_mint, burn_program, rest_accounts @ ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    if data.len() < 10 || data[8] > 1 {
        return Err(Fail::BadInstruction.into());
    }
    let (wrap, unwrap) = (u64_at(data, 0), data[8] == 1);
    let (sol, inner) = if wrap > 0 || unwrap {
        let [wsol, token_program, inner @ ..] = rest_accounts else { return Err(Fail::BadAccounts.into()) };
        (Some((wsol, token_program)), inner)
    } else {
        (None, rest_accounts)
    };
    let k = data[9] as usize;
    if k > MAX_FLOORS || data.len() < 10 + 9 * k {
        return Err(Fail::BadInstruction.into());
    }
    let (checks, after_checks) = data[10..].split_at(9 * k);
    let Some((&n, rest)) = after_checks.split_first() else { return Err(Fail::BadInstruction.into()) };
    let n = n as usize;
    if n > MAX_INNER || inner.len() < n || rest.len() < n {
        return Err(Fail::BadInstruction.into());
    }
    // With floors, the guard program follows the inner accounts; without, nothing does.
    let (inner, after) = inner.split_at(n);
    let guard = match (k, after) {
        (0, []) => None,
        (1.., [guard]) if guard.key() == &GUARD_PROGRAM => Some(guard),
        _ => return Err(Fail::BadAccounts.into()),
    };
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
    let mut parts: [&[u8]; 4 + 2 * MAX_INNER] = [&[]; 4 + 2 * MAX_INNER];
    parts[0] = target.key();
    // wrap, unwrap and the floors
    parts[1] = &data[..10 + 9 * k];
    parts[2] = &count;
    for i in 0..n {
        // The relayer only pays: an approved instruction can not spend the relayer's signature.
        if inner[i].key() == relayer.key() {
            return Err(Fail::BadAccounts.into());
        }
        parts[3 + 2 * i] = inner[i].key().as_ref();
        parts[4 + 2 * i] = &flags[i..i + 1];
    }
    parts[3 + 2 * n] = inner_data;
    let mut action = [0u8; 32];
    sha256_parts(&parts[..4 + 2 * n], &mut action);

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
    burn(burn_from, burn_mint, burn_program, authority, &Signer::from(&seeds))?;

    // The only wrapped SOL account used: the authority's own associated token account.
    if let Some((wsol, token_program)) = sol {
        let (expected, _) = find_program_address(&[authority.key(), &TOKEN_PROGRAM, &WSOL], &ATA_PROGRAM);
        if wsol.key() != &expected || token_program.key() != &TOKEN_PROGRAM || !wsol.is_owned_by(&TOKEN_PROGRAM) {
            return Err(Fail::BadAccounts.into());
        }
        if wrap > 0 {
            Transfer { from: authority, to: wsol, lamports: wrap }.invoke_signed(&[Signer::from(&seeds)])?;
            // SyncNative: the token balance follows the lamports.
            let metas = [AccountMeta::writable(wsol.key())];
            slice_invoke_signed(&Instruction { program_id: &TOKEN_PROGRAM, data: &[17], accounts: &metas }, &[wsol], &[])?;
        }
    }

    slice_invoke_signed(&Instruction { program_id: target.key(), data: inner_data, accounts: metas }, &infos[..n], &[Signer::from(&seeds)])?;

    // Floors are checked right after the instruction, before any unwrap.
    if let Some(guard) = guard {
        for floor in checks.chunks_exact(9) {
            let account = inner.get(floor[0] as usize).ok_or(Fail::BadInstruction)?;
            if account.key() == authority.key() {
                // The authority's own SOL.
                let metas = [AccountMeta::readonly(account.key())];
                slice_invoke(&Instruction { program_id: guard.key(), data: &floor[1..], accounts: &metas }, &[account])?;
            } else {
                let metas = [AccountMeta::readonly(account.key()), AccountMeta::readonly(authority.key())];
                slice_invoke(&Instruction { program_id: guard.key(), data: &floor[1..], accounts: &metas }, &[account, authority])?;
            }
        }
    }

    if unwrap {
        // CloseAccount: everything left in the wrapped SOL account returns to the authority as SOL.
        if let Some((wsol, _)) = sol {
            let metas = [AccountMeta::writable(wsol.key()), AccountMeta::writable(authority.key()), AccountMeta::readonly_signer(authority.key())];
            slice_invoke_signed(&Instruction { program_id: &TOKEN_PROGRAM, data: &[9], accounts: &metas }, &[wsol, authority, authority], &[Signer::from(&seeds)])?;
        }
    }

    if fee > 0 {
        Transfer { from: authority, to: relayer, lamports: fee }.invoke_signed(&[Signer::from(&seeds)])?;
    }
    Ok(())
}

/// Burns 69 of the BBLX mint from a token account the authority owns.
fn burn(from: &AccountInfo, mint: &AccountInfo, token_program: &AccountInfo, authority: &AccountInfo, signer: &Signer) -> ProgramResult {
    let program = token_program.key();
    if mint.key() != &BURN_MINT || (program != &TOKEN_PROGRAM && program != &TOKEN_2022_PROGRAM) || !mint.is_owned_by(program) || !from.is_owned_by(program) {
        return Err(Fail::BadAccounts.into());
    }
    let decimals = *mint.try_borrow_data()?.get(44).ok_or(Fail::BadAccounts)?;
    if from.try_borrow_data()?.get(32..64) != Some(&authority.key()[..]) {
        return Err(Fail::BadAccounts.into());
    }
    let amount = 10u64.checked_pow(decimals as u32).and_then(|one| one.checked_mul(BURN_TOKENS)).ok_or(Fail::BadAccounts)?;
    let mut data = [8u8; 9]; // Burn
    data[1..].copy_from_slice(&amount.to_le_bytes());
    let metas = [AccountMeta::writable(from.key()), AccountMeta::writable(mint.key()), AccountMeta::readonly_signer(authority.key())];
    slice_invoke_signed(&Instruction { program_id: program, data: &data, accounts: &metas }, &[from, mint, authority], core::slice::from_ref(signer))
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
