//! BloxVault Gate, the executing half (experiment: not audited).
//!
//! The Lean program (`lean/Gate.lean`) checks the vault key and the ML-DSA-44 signature and records an approval in
//! a state account it owns. This program holds the funds and carries out exactly the approved instruction, once,
//! signing as the authority `["gate", state]`. It verifies no signature itself: it trusts only that record.
//!
//! Burn: every executed order burns 69 of one token (BBLX) from the authority's token account, before the inner
//! instruction. The mint is fixed when the program is built. A vault holding less than that can not run an order
//! until more is sent to it.
//!
//! Opening buys: a vault can run no order until `open` has swapped 0.02 SOL into BBLX through Jupiter. The swap is
//! signed by a separate address, `["buy", state]`, which holds nothing but that SOL, so whatever route the caller
//! passes can not touch the vault. What it bought is then moved into the authority's BBLX account. 5% slippage, checked
//! here and not by the app: the account must receive at least 95% of what 0.02 SOL buys at the current reserves of the
//! BBLX pool (before pool fees), whatever route was used.
//!
//! Checkpoint mode (off unless the vault turns it on): every order then waits until Blueshift's Afterglow has
//! finalized a post-quantum checkpoint newer than the moment the order was queued, or until 24 hours have passed, so a
//! stalled checkpoint can not lock a vault. Afterglow is experimental, unaudited and upgradeable; if it lied, the only
//! thing lost is this extra wait, and every order still needs the ML-DSA-44 approval. The mode is turned on and off by
//! an approved order whose target is this program (data: one byte, 1 or 0), so turning it off waits too.
//!
//! Two kinds of order do not wait, because what they move stays with the vault, and only with a fee of at most
//! `INSTANT_FEE`: a Jupiter swap with a floor that makes a token account of the authority end up with more than it had,
//! and a Jupiter Perps request (open or close) whose owner and funds account are the authority's. The swap rule trusts
//! the signed floor: it does not price the trade.
//!
//! Instructions
//! - 0 open     [payer (signer, writable), state, done (writable), system program, buyer (writable),
//!               buyer wrapped SOL account (writable), Token program, authority BBLX account (writable), BBLX mint,
//!               Jupiter program, buyer BBLX account (writable), token program of BBLX, BBLX pool, pool BBLX reserve,
//!               pool wrapped SOL reserve, then the accounts of the swap, in its own order]
//!              data: 0 | minimum BBLX out u64 | n u8 | n flag bytes | swap data
//! - 1 execute  [relayer (signer, writable), state, done (writable), authority (writable), system program,
//!               target program, burn token account (writable), burn mint (writable), its token program,
//!               checkpoint mode account ["pq", state] (writable), Afterglow Latest account,
//!               then the accounts of the inner instruction, in its own order]
//!              data: 1 | wrap u64 | unwrap u8 | k u8 | k x (account index u8, floor u64) | n u8
//!                    | n flag bytes (1 signer, 2 writable) | inner data
//!              When wrap > 0 or unwrap = 1, two accounts come before the inner ones: the authority's wrapped SOL
//!              token account (writable) and the Token program.
//! - 2 queue    [state, done, checkpoint mode account (writable)]  no data. Anyone can call it: it notes when the
//!              approved order was first seen. Only needed while checkpoint mode is on.
//! - 3 approve  [vault key (signer), done (writable), vector account, instructions sysvar]
//!              data: 3 | state (32) | expiry u64 | fee u64 | action hash (32). Linked vaults only.
//! - 4 open (new vault, linked from the start): the accounts of `open` with the state key signing and the vector account
//!              before the accounts of the swap.
//! - 5 close (linked vaults)  [vault key (signer), done (writable), vector account, instructions sysvar]
//!              data: 5 | state (32). Nothing is approved for the vault again.
//!
//! Vector: a vault is "linked" once its approvals come from a Blueshift Vector account of its ML-DSA-44 key instead of
//! the Lean program. A new vault starts linked; an old one becomes linked by an order, approved the old way, whose
//! target is this program (data: one byte 2, account: the vector account). The vault key still signs every approval.
//! The Lean proofs do not cover this path.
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
    sysvars::{clock::Clock, instructions::Instructions, rent::Rent, Sysvar},
    ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, Transfer};

program_entrypoint!(process, 64);
no_allocator!();
nostd_panic_handler!();

/// The Lean program whose approvals are obeyed. Fixed when this program is built.
#[cfg(feature = "mainnet")]
pub const LEAN_PROGRAM: Pubkey = pinocchio_pubkey::from_str("TSzJMe5ayZsTfEDk43USkwuQXseC4NbrneZrkot8krH");
#[cfg(not(feature = "mainnet"))]
pub const LEAN_PROGRAM: Pubkey = pinocchio_pubkey::from_str(env!("GATE_LEAN_ID"));
/// The Lean balance guard the floors are checked by. Fixed when this program is built.
#[cfg(feature = "mainnet")]
pub const GUARD_PROGRAM: Pubkey = pinocchio_pubkey::from_str("9SMFvPQ4fYW5f2iutEcHsFjXPguyzqPQALKn4JQk4foa");
#[cfg(not(feature = "mainnet"))]
pub const GUARD_PROGRAM: Pubkey = pinocchio_pubkey::from_str(env!("GATE_GUARD_ID"));
/// The token every order burns. Fixed when this program is built.
#[cfg(feature = "mainnet")]
pub const BURN_MINT: Pubkey = pinocchio_pubkey::from_str("FTm1bfhjFwbecFL5EeFXb5hU6Rj6jnV72szmAMWFpump");
#[cfg(not(feature = "mainnet"))]
pub const BURN_MINT: Pubkey = pinocchio_pubkey::from_str(env!("GATE_BURN_MINT"));
/// How many whole tokens each order burns.
pub const BURN_TOKENS: u64 = 69;
/// The only program the opening buy goes through.
pub const JUPITER: Pubkey = pinocchio_pubkey::pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
/// What opening a vault spends on BBLX.
pub const BUY_LAMPORTS: u64 = 20_000_000;
/// The BBLX / SOL pool (Pump AMM) whose reserves price the opening buy.
#[cfg(feature = "mainnet")]
pub const BURN_POOL: Pubkey = pinocchio_pubkey::from_str("Ek2LqUWXzBt3rLu7W8qZo5GBq8Piz2KKPv8qhrLesTKX");
#[cfg(not(feature = "mainnet"))]
pub const BURN_POOL: Pubkey = pinocchio_pubkey::from_str(env!("GATE_BURN_POOL"));
/// The most, in percent, the opening buy may fall short of the pool price.
pub const SLIPPAGE: u64 = 5;
/// The most accounts an inner instruction can list. Real Jupiter routes asked with `maxAccounts=20` list 26 to 28.
pub const MAX_INNER: usize = 48;
const TOKEN_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA_PROGRAM: Pubkey = pinocchio_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL: Pubkey = pinocchio_pubkey::pubkey!("So11111111111111111111111111111111111111112");
/// Blueshift's Afterglow, and the account that names its latest finalized checkpoint.
pub const AFTERGLOW: Pubkey = pinocchio_pubkey::pubkey!("Afterg1owgMvi2UpoXsuQUsFYPEXR7MXJQfv3T5B1xGQ");
pub const LATEST: Pubkey = pinocchio_pubkey::pubkey!("4CMuo1Av846ucgabiWVtL7Kyub6SGjhfXNz1RoZyfXMk");
const LATEST_DISC: [u8; 8] = [0xee, 0x54, 0x39, 0x5b, 0xde, 0x0a, 0xe5, 0xa7];
/// After this long an order runs without a checkpoint.
pub const FALLBACK_SECONDS: i64 = 24 * 60 * 60;
/// The most an order that does not wait can pay the relayer: the fee is the one way it could send SOL out.
pub const INSTANT_FEE: u64 = 20_000_000;
pub const JUPITER_PERPS: Pubkey = pinocchio_pubkey::pubkey!("PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu");
const PERPS_OPEN: [u8; 8] = *include_bytes!("perps_open.bin");
const PERPS_CLOSE: [u8; 8] = *include_bytes!("perps_close.bin");
/// The checkpoint mode account: on u8 (padded to 8) | queued approval number u64 | queued slot u64 | queued time i64 |
/// queued action hash. The hash is kept too, because a vault closed and made again starts its numbers over.
const PQ_LEN: usize = 64;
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

/// Blueshift's Vector program and its ML-DSA-44 verifier. Both are upgradeable by Blueshift; every approval still
/// needs the vault key's own signature, so neither can approve anything alone.
pub const VECTOR: Pubkey = pinocchio_pubkey::pubkey!("vector6ET6FCE7SuVSX4sySruk7LmVKbgrHKfGZMeny");
pub const MLDSA44: Pubkey = pinocchio_pubkey::pubkey!("MLDSA44TaUaTDm3hyxNPM5JTq4ZnjVLeRKicWeXuWzA");
/// A finished ML-DSA-44 Vector account: 112 header, 1,312 public key, 20,544 prepared key. The prepared key ends with
/// the 64-byte hash of the public key.
const VECTOR_LEN: usize = 112 + 1312 + 20544;
const VECTOR_VERIFIER: usize = 64;
const VECTOR_KEY_HASH: usize = VECTOR_LEN - 64;
/// The same hash in a Lean state account.
const LEAN_KEY_HASH: usize = 20544;
/// A vault approved through Vector keeps everything in its `done` account, grown to this size:
/// last approval carried out u64 | vault key (32) | vector account (32) | approval number u64 | expiry u64 | fee u64 |
/// action hash (32).
const LINKED_LEN: usize = 128;
const L_OWNER: usize = 8;
const L_VECTOR: usize = 40;
const L_NUMBER: usize = 72;
const L_EXPIRY: usize = 80;
const L_FEE: usize = 88;
const L_ACTION: usize = 96;

#[repr(u32)]
enum Fail {
    BadInstruction = 1,
    BadAccounts,
    NotAState,
    NotApproved,
    AlreadyDone,
    Expired,
    WrongAction,
    #[allow(dead_code)] // kept so the error numbers after it do not move
    WrongTarget,
    BoughtTooLittle,
    NotQueued,
    NoCheckpointYet,
    BadSetting,
    /// Not a finished ML-DSA-44 Vector account, or not one with this vault's key.
    BadVector,
    /// No Vector `Advance` for the vault's account in the transaction.
    NotSigned,
}
impl From<Fail> for ProgramError {
    fn from(f: Fail) -> Self {
        ProgramError::Custom(f as u32)
    }
}

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match data.split_first() {
        Some((0, rest)) => open(program_id, accounts, rest),
        Some((1, rest)) => execute(program_id, accounts, rest),
        Some((2, [])) => queue(program_id, accounts),
        Some((3, rest)) => approve(program_id, accounts, rest),
        Some((4, rest)) => open_linked(program_id, accounts, rest),
        Some((5, rest)) => close_linked(program_id, accounts, rest),
        _ => Err(Fail::BadInstruction.into()),
    }
}

fn check_state(state: &AccountInfo) -> ProgramResult {
    if !state.is_owned_by(&LEAN_PROGRAM) || state.data_len() != STATE_LEN || u64_at(&state.try_borrow_data()?, 0) != MAGIC {
        return Err(Fail::NotAState.into());
    }
    Ok(())
}

/// Whether this vault takes its approvals from Vector. `done` must already be checked to be the state's.
fn is_linked(program_id: &Pubkey, done: &AccountInfo) -> bool {
    done.is_owned_by(program_id) && done.data_len() == LINKED_LEN
}

/// The `done` account of a vault, checked, and whether the vault is linked. A linked vault no longer reads its Lean
/// state account (a new one never had it); any other must have a valid one.
fn check_vault(program_id: &Pubkey, state: &AccountInfo, done: &AccountInfo) -> Result<bool, ProgramError> {
    let (address, _) = find_program_address(&[b"done", state.key()], program_id);
    if done.key() != &address {
        return Err(Fail::BadAccounts.into());
    }
    if is_linked(program_id, done) {
        return Ok(true);
    }
    check_state(state)?;
    if !done.is_owned_by(program_id) || done.data_len() != DONE_LEN {
        return Err(Fail::BadAccounts.into());
    }
    Ok(false)
}

/// The latest approval of a vault: its number, expiry, fee and action hash.
fn approval(state: &AccountInfo, done: &AccountInfo, linked: bool) -> Result<(u64, u64, u64, [u8; 32]), ProgramError> {
    let mut action = [0u8; 32];
    if linked {
        let data = done.try_borrow_data()?;
        action.copy_from_slice(&data[L_ACTION..L_ACTION + 32]);
        return Ok((u64_at(&data, L_NUMBER), u64_at(&data, L_EXPIRY), u64_at(&data, L_FEE), action));
    }
    let record = state.try_borrow_data()?;
    if u64_at(&record, APPROVED) != 1 {
        return Err(Fail::NotApproved.into());
    }
    action.copy_from_slice(&record[ACTION..ACTION + 32]);
    Ok((u64_at(&record, NONCE), u64_at(&record, EXPIRY), u64_at(&record, FEE), action))
}

/// A finished Vector account whose signatures are checked by the ML-DSA-44 verifier.
fn check_vector(vector: &AccountInfo) -> ProgramResult {
    if !vector.is_owned_by(&VECTOR) || vector.data_len() != VECTOR_LEN {
        return Err(Fail::BadVector.into());
    }
    let data = vector.try_borrow_data()?;
    // A zero nonce is an account that is not finished.
    if data[VECTOR_VERIFIER..VECTOR_VERIFIER + 32] != MLDSA44 || data[..32] == [0; 32] {
        return Err(Fail::BadVector.into());
    }
    Ok(())
}

/// Write a vault's `done` account as a linked one, starting at approval number `number` with nothing waiting.
fn set_linked(done: &AccountInfo, number: u64, owner: &[u8], vector: &[u8]) -> ProgramResult {
    let mut data = done.try_borrow_mut_data()?;
    data.fill(0);
    data[..8].copy_from_slice(&number.to_le_bytes());
    data[L_OWNER..L_OWNER + 32].copy_from_slice(owner);
    data[L_VECTOR..L_VECTOR + 32].copy_from_slice(vector);
    data[L_NUMBER..L_NUMBER + 8].copy_from_slice(&number.to_le_bytes());
    Ok(())
}

/// Move a vault with a Lean state account to Vector approvals. Runs as an order approved the old way, so both old
/// keys agree to it; the account must hold the very ML-DSA key the vault was made with.
#[inline(never)]
fn link(relayer: &AccountInfo, state: &AccountInfo, done: &AccountInfo, vector: &AccountInfo) -> ProgramResult {
    check_vector(vector)?;
    if vector.try_borrow_data()?[VECTOR_KEY_HASH..] != state.try_borrow_data()?[LEAN_KEY_HASH..LEAN_KEY_HASH + 64] {
        return Err(Fail::BadVector.into());
    }
    let short = Rent::get()?.minimum_balance(LINKED_LEN).saturating_sub(done.lamports());
    if short > 0 {
        Transfer { from: relayer, to: done, lamports: short }.invoke()?;
    }
    let number = u64_at(&done.try_borrow_data()?, 0);
    done.resize(LINKED_LEN)?;
    let record = state.try_borrow_data()?;
    set_linked(done, number, &record[8..40], vector.key())
}

/// Approve an action of a linked vault. Two signatures: the vault key signs the transaction, and Vector's `Advance`
/// in the same transaction proves the ML-DSA-44 key signed all of it, this instruction included.
/// Accounts: [vault key (signer), done (writable), vector account, instructions sysvar].
/// Data: state (32) | expiry slot u64 | fee u64 | action hash (32).
#[inline(never)]
fn approve(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 80 {
        return Err(Fail::BadInstruction.into());
    }
    let (done, _) = both_signatures(program_id, accounts, &data[..32])?;
    let expiry = u64_at(data, 32);
    if Clock::get()?.slot > expiry {
        return Err(Fail::Expired.into());
    }
    let mut record = done.try_borrow_mut_data()?;
    let number = u64_at(&record, L_NUMBER) + 1;
    record[L_NUMBER..L_NUMBER + 8].copy_from_slice(&number.to_le_bytes());
    record[L_EXPIRY..L_ACTION].copy_from_slice(&data[32..48]);
    record[L_ACTION..L_ACTION + 32].copy_from_slice(&data[48..80]);
    Ok(())
}

/// Close a linked vault for good: nothing is approved or run for it again. Same two signatures as an approval. Like
/// the Lean `close`, it does not look at what the authority still holds, so move everything out first.
/// Accounts: [vault key (signer), done (writable), vector account, instructions sysvar]. Data: state (32).
#[inline(never)]
fn close_linked(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 32 {
        return Err(Fail::BadInstruction.into());
    }
    let (done, _) = both_signatures(program_id, accounts, data)?;
    let last = u64_at(&done.try_borrow_data()?, 0);
    // No vault key and no vector account: no approval can ever pass, and none is waiting.
    set_linked(done, last, &[0; 32], &[0; 32])
}

/// The two signatures of a linked vault: its vault key signs, and its Vector account's `Advance` is in the
/// transaction. Returns the vault's `done` account.
fn both_signatures<'a>(program_id: &Pubkey, accounts: &'a [AccountInfo], state: &[u8]) -> Result<(&'a AccountInfo, &'a AccountInfo), ProgramError> {
    let [owner, done, vector, sysvar, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    let (address, _) = find_program_address(&[b"done", state], program_id);
    if done.key() != &address || !is_linked(program_id, done) {
        return Err(Fail::BadAccounts.into());
    }
    check_vector(vector)?;
    {
        let record = done.try_borrow_data()?;
        if !owner.is_signer() || owner.key()[..] != record[L_OWNER..L_OWNER + 32] || vector.key()[..] != record[L_VECTOR..L_VECTOR + 32] {
            return Err(Fail::BadAccounts.into());
        }
    }
    signed_by_vector(program_id, sysvar, vector)?;
    Ok((done, vector))
}

/// That this very instruction is a top-level one, and that the same transaction has a Vector `Advance` listing the
/// account. Vector fails the whole transaction unless the account's key signed every instruction of it.
fn signed_by_vector(program_id: &Pubkey, sysvar: &AccountInfo, vector: &AccountInfo) -> ProgramResult {
    let instructions = Instructions::try_from(sysvar)?;
    let current = instructions.load_current_index() as usize;
    // Called from another program, the instruction at this index would be that program's.
    if instructions.load_instruction_at(current)?.get_program_id() != program_id {
        return Err(Fail::NotSigned.into());
    }
    let mut index = 0;
    while let Ok(ix) = instructions.load_instruction_at(index) {
        if ix.get_program_id() == &VECTOR && ix.get_instruction_data().first() == Some(&0) {
            let mut at = 0;
            while let Ok(meta) = ix.get_account_meta_at(at) {
                if &meta.key == vector.key() {
                    return Ok(());
                }
                at += 1;
            }
        }
        index += 1;
    }
    Err(Fail::NotSigned.into())
}

/// The address of a vault's checkpoint mode account, checked.
fn pq_bump(program_id: &Pubkey, state: &AccountInfo, pq: &AccountInfo) -> Result<u8, ProgramError> {
    let (address, bump) = find_program_address(&[b"pq", state.key()], program_id);
    if pq.key() != &address {
        return Err(Fail::BadAccounts.into());
    }
    Ok(bump)
}

/// Whether checkpoint mode is on. A vault that never turned it on has no account there.
fn pq_on(program_id: &Pubkey, pq: &AccountInfo) -> Result<bool, ProgramError> {
    Ok(pq.is_owned_by(program_id) && pq.data_len() == PQ_LEN && pq.try_borrow_data()?[0] == 1)
}

/// The newest finalized checkpoint slot, or 0 when there is none to read.
fn checkpoint_slot(latest: &AccountInfo) -> Result<u64, ProgramError> {
    if latest.key() != &LATEST {
        return Err(Fail::BadAccounts.into());
    }
    if !latest.is_owned_by(&AFTERGLOW) || latest.data_len() < 16 {
        return Ok(0);
    }
    let data = latest.try_borrow_data()?;
    Ok(if data[..8] == LATEST_DISC { u64_at(&data, 8) } else { 0 })
}

/// Turn checkpoint mode on or off, making the account the first time. The relayer pays its rent; the signed fee covers it.
#[inline(never)]
fn set_mode(program_id: &Pubkey, relayer: &AccountInfo, state: &AccountInfo, pq: &AccountInfo, bump: [u8; 1], on: u8) -> ProgramResult {
    if !pq.is_owned_by(program_id) {
        let seeds = [Seed::from(b"pq"), Seed::from(state.key()), Seed::from(&bump)];
        let short = Rent::get()?.minimum_balance(PQ_LEN).saturating_sub(pq.lamports());
        if short > 0 {
            Transfer { from: relayer, to: pq, lamports: short }.invoke()?;
        }
        Allocate { account: pq, space: PQ_LEN as u64 }.invoke_signed(&[Signer::from(&seeds)])?;
        Assign { account: pq, owner: program_id }.invoke_signed(&[Signer::from(&seeds)])?;
    }
    pq.try_borrow_mut_data()?[0] = on;
    Ok(())
}

/// Whether the account is a token account the authority owns, and what it holds.
fn vault_tokens(account: &AccountInfo, authority: &AccountInfo) -> Result<Option<u64>, ProgramError> {
    if !(account.is_owned_by(&TOKEN_PROGRAM) || account.is_owned_by(&TOKEN_2022_PROGRAM)) || account.data_len() < 165 {
        return Ok(None);
    }
    let data = account.try_borrow_data()?;
    Ok((data[32..64] == authority.key()[..]).then(|| u64_at(&data, 64)))
}

/// Whether an order only moves things between the vault's own places (see the top of this file). Read before it runs.
#[inline(never)]
fn stays_in_vault(target: &AccountInfo, authority: &AccountInfo, inner: &[AccountInfo], checks: &[u8], data: &[u8], wrap: u64, wsol: Option<&AccountInfo>) -> Result<bool, ProgramError> {
    if target.key() == &JUPITER {
        for floor in checks.chunks_exact(9) {
            let account = inner.get(floor[0] as usize).ok_or(Fail::BadInstruction)?;
            // Wrapped SOL the order puts there itself does not count as arriving.
            if wrap > 0 && wsol.is_some_and(|w| w.key() == account.key()) {
                continue;
            }
            if vault_tokens(account, authority)?.is_some_and(|had| u64_at(floor, 1) > had) {
                return Ok(true);
            }
        }
    } else if target.key() == &JUPITER_PERPS && inner.len() > 1 && (data.starts_with(&PERPS_OPEN) || data.starts_with(&PERPS_CLOSE)) {
        return Ok(inner[0].key() == authority.key() && vault_tokens(&inner[1], authority)?.is_some());
    }
    Ok(false)
}

/// Note when an approved order was first seen. A later call for the same approval changes nothing.
fn queue(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [state, done, pq, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    let linked = check_vault(program_id, state, done)?;
    pq_bump(program_id, state, pq)?;
    if !pq_on(program_id, pq)? {
        return Err(Fail::BadAccounts.into());
    }
    let (number, expiry, _, action) = approval(state, done, linked)?;
    if number <= u64_at(&done.try_borrow_data()?, 0) {
        return Err(Fail::AlreadyDone.into());
    }
    let clock = Clock::get()?;
    if clock.slot > expiry {
        return Err(Fail::Expired.into());
    }
    let mut data = pq.try_borrow_mut_data()?;
    if u64_at(&data, 8) != number || data[32..64] != action {
        data[32..64].copy_from_slice(&action);
        data[8..16].copy_from_slice(&number.to_le_bytes());
        data[16..24].copy_from_slice(&clock.slot.to_le_bytes());
        data[24..32].copy_from_slice(&clock.unix_timestamp.to_le_bytes());
    }
    Ok(())
}

/// Buy a vault with a Lean state account its BBLX, then make the `done` account of its state. Anyone can pay for it.
fn open(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [_, state, ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    check_state(state)?;
    buy_and_make(program_id, accounts, None, data)
}

/// Open a new vault that uses Vector from the start: no Lean state account. The state key signs, and the payer
/// becomes the vault key. The accounts of `open`, with the vector account before those of the swap.
fn open_linked(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if accounts.len() < 16 || !accounts[1].is_signer() {
        return Err(Fail::BadAccounts.into());
    }
    let vector = &accounts[15];
    check_vector(vector)?;
    buy_and_make(program_id, accounts, Some(vector), data)
}

/// The shared part: the opening buy, and the vault's `done` account.
fn buy_and_make(program_id: &Pubkey, accounts: &[AccountInfo], vector: Option<&AccountInfo>, data: &[u8]) -> ProgramResult {
    let [payer, state, done, system, buyer, wsol, token_program, bought, mint, jupiter, passing, burn_program, pool, pool_base, pool_quote, rest_accounts @ ..] = accounts else { return Err(Fail::BadAccounts.into()) };
    let inner = match vector {
        Some(_) => &rest_accounts[1..],
        None => rest_accounts,
    };
    if data.len() < 9 {
        return Err(Fail::BadInstruction.into());
    }
    let n = data[8] as usize;
    let rest = &data[9..];
    if n > MAX_INNER || inner.len() != n || rest.len() < n {
        return Err(Fail::BadInstruction.into());
    }
    let (flags, swap) = rest.split_at(n);
    if !payer.is_signer() || system.key() != &pinocchio_system::ID || token_program.key() != &TOKEN_PROGRAM || jupiter.key() != &JUPITER {
        return Err(Fail::BadAccounts.into());
    }
    let (address, bump) = find_program_address(&[b"done", state.key()], program_id);
    if done.key() != &address || done.is_owned_by(program_id) {
        return Err(Fail::BadAccounts.into());
    }

    // What is bought ends up in the authority's own BBLX account.
    let (authority, _) = find_program_address(&[b"gate", state.key()], program_id);
    let token = mint.owner();
    if mint.key() != &BURN_MINT || burn_program.key() != token || (token != &TOKEN_PROGRAM && token != &TOKEN_2022_PROGRAM) || !bought.is_owned_by(token) {
        return Err(Fail::BadAccounts.into());
    }
    if bought.try_borrow_data()?.get(..64).map(|d| d[..32] == BURN_MINT[..] && d[32..] == authority[..]) != Some(true) {
        return Err(Fail::BadAccounts.into());
    }
    let decimals = *mint.try_borrow_data()?.get(44).ok_or(Fail::BadAccounts)?;
    // Priced before the swap moves the pool.
    let (tokens, sol) = pool_price(pool, pool_base, pool_quote)?;

    // The buyer: its own address, its own wrapped SOL account, nothing of the vault's.
    let (buyer_address, buyer_bump) = find_program_address(&[b"buy", state.key()], program_id);
    let (expected, _) = find_program_address(&[&buyer_address, &TOKEN_PROGRAM, &WSOL], &ATA_PROGRAM);
    if buyer.key() != &buyer_address || wsol.key() != &expected || !wsol.is_owned_by(&TOKEN_PROGRAM) {
        return Err(Fail::BadAccounts.into());
    }
    let buyer_bump = [buyer_bump];
    let buyer_seeds = [Seed::from(b"buy"), Seed::from(state.key()), Seed::from(&buyer_bump)];

    // The swap delivers to the buyer's own BBLX account, which is emptied and closed below.
    let (expected, _) = find_program_address(&[&buyer_address, token, mint.key()], &ATA_PROGRAM);
    if passing.key() != &expected || !passing.is_owned_by(token) {
        return Err(Fail::BadAccounts.into());
    }
    let had = token_amount(bought)?;
    Transfer { from: payer, to: wsol, lamports: BUY_LAMPORTS }.invoke()?;
    let sync = [AccountMeta::writable(wsol.key())];
    slice_invoke(&Instruction { program_id: &TOKEN_PROGRAM, data: &[17], accounts: &sync }, &[wsol])?;
    // Read after the sync: SOL anyone sent here earlier is counted, so it can not block the check below.
    let wrapped = token_amount(wsol)?;

    let mut metas: [core::mem::MaybeUninit<AccountMeta>; MAX_INNER] = [const { core::mem::MaybeUninit::uninit() }; MAX_INNER];
    let mut infos: [&AccountInfo; MAX_INNER] = [buyer; MAX_INNER];
    for i in 0..n {
        // The payer only pays: the swap can not use its signature.
        if inner[i].key() == payer.key() {
            return Err(Fail::BadAccounts.into());
        }
        metas[i].write(AccountMeta::new(inner[i].key(), flags[i] & WRITABLE != 0, flags[i] & SIGNER != 0));
        infos[i] = &inner[i];
    }
    // SAFETY: the first n entries were written just above.
    let metas = unsafe { core::slice::from_raw_parts(metas.as_ptr() as *const AccountMeta, n) };
    slice_invoke_signed(&Instruction { program_id: &JUPITER, data: swap, accounts: metas }, &infos[..n], &[Signer::from(&buyer_seeds)])?;

    if wrapped.saturating_sub(token_amount(wsol)?) != BUY_LAMPORTS {
        return Err(Fail::BoughtTooLittle.into());
    }
    // Move all of it to the vault (TransferChecked), and close the passing account.
    let mut transfer = [12u8; 10];
    transfer[1..9].copy_from_slice(&token_amount(passing)?.to_le_bytes());
    transfer[9] = decimals;
    let metas = [AccountMeta::writable(passing.key()), AccountMeta::readonly(mint.key()), AccountMeta::writable(bought.key()), AccountMeta::readonly_signer(buyer.key())];
    slice_invoke_signed(&Instruction { program_id: token, data: &transfer, accounts: &metas }, &[passing, mint, bought, buyer], &[Signer::from(&buyer_seeds)])?;
    // The caller may ask for more than the pool price allows, never for less:
    // got >= 95% of tokens * 0.02 SOL / (sol + 0.02 SOL), multiplied out.
    let got = token_amount(bought)?.saturating_sub(had);
    let worth = (tokens as u128).saturating_mul((BUY_LAMPORTS * (100 - SLIPPAGE)) as u128);
    if got < u64_at(data, 0) || (got as u128).saturating_mul(sol.saturating_add(BUY_LAMPORTS) as u128 * 100) < worth {
        return Err(Fail::BoughtTooLittle.into());
    }
    let close = [AccountMeta::writable(passing.key()), AccountMeta::writable(payer.key()), AccountMeta::readonly_signer(buyer.key())];
    slice_invoke_signed(&Instruction { program_id: token, data: &[9], accounts: &close }, &[passing, payer, buyer], &[Signer::from(&buyer_seeds)])?;
    let close = [AccountMeta::writable(wsol.key()), AccountMeta::writable(payer.key()), AccountMeta::readonly_signer(buyer.key())];
    slice_invoke_signed(&Instruction { program_id: &TOKEN_PROGRAM, data: &[9], accounts: &close }, &[wsol, payer, buyer], &[Signer::from(&buyer_seeds)])?;
    // Whatever SOL the buyer still holds goes back to the payer.
    let left = buyer.lamports();
    if left > 0 {
        Transfer { from: buyer, to: payer, lamports: left }.invoke_signed(&[Signer::from(&buyer_seeds)])?;
    }

    let bump = [bump];
    let seeds = [Seed::from(b"done"), Seed::from(state.key()), Seed::from(&bump)];
    let size = if vector.is_some() { LINKED_LEN } else { DONE_LEN };
    let short = Rent::get()?.minimum_balance(size).saturating_sub(done.lamports());
    if short > 0 {
        Transfer { from: payer, to: done, lamports: short }.invoke()?;
    }
    Allocate { account: done, space: size as u64 }.invoke_signed(&[Signer::from(&seeds)])?;
    Assign { account: done, owner: program_id }.invoke_signed(&[Signer::from(&seeds)])?;
    match vector {
        Some(vector) => set_linked(done, 0, payer.key(), vector.key()),
        None => Ok(()),
    }
}

/// The pool's BBLX reserve and the SOL it prices against. A Pump AMM pool account names its two reserve accounts at
/// offsets 139 and 171, and adds "virtual" SOL (i128 at offset 245) to the real reserve when it prices a swap.
fn pool_price(pool: &AccountInfo, base: &AccountInfo, quote: &AccountInfo) -> Result<(u64, u64), ProgramError> {
    let data = pool.try_borrow_data()?;
    if pool.key() != &BURN_POOL || data.len() < 261 || data[43..75] != BURN_MINT || data[75..107] != WSOL
        || data[139..171] != base.key()[..] || data[171..203] != quote.key()[..] {
        return Err(Fail::BadAccounts.into());
    }
    // The virtual amount must fit a u64 and be positive; otherwise the layout is not the one read here.
    if u64_at(&data, 253) != 0 {
        return Err(Fail::BadAccounts.into());
    }
    let sol = token_amount(quote)?.checked_add(u64_at(&data, 245)).ok_or(Fail::BadAccounts)?;
    Ok((token_amount(base)?, sol))
}

fn token_amount(account: &AccountInfo) -> Result<u64, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < 72 {
        return Err(Fail::BadAccounts.into());
    }
    Ok(u64_at(&data, 64))
}

fn execute(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [relayer, state, done, authority, system, target, burn_from, burn_mint, burn_program, pq, latest, rest_accounts @ ..] = accounts else { return Err(Fail::BadAccounts.into()) };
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
    let linked = check_vault(program_id, state, done)?;

    let (address, bump) = find_program_address(&[b"gate", state.key()], program_id);
    if authority.key() != &address {
        return Err(Fail::BadAccounts.into());
    }
    let pq_seed = [pq_bump(program_id, state, pq)?];
    // This program as the target is the checkpoint mode setting, never a call into itself.
    let setting = target.key() == program_id;
    // One byte 0 or 1 sets checkpoint mode; one byte 2 with the vector account moves the vault to Vector approvals.
    let linking = setting && n == 1 && inner_data == [2] && !linked;
    if setting && !(sol.is_none() && k == 0 && (linking || n == 0 && matches!(inner_data, [0] | [1]))) {
        return Err(Fail::BadSetting.into());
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

    let (number, expiry, fee, approved) = approval(state, done, linked)?;
    {
        let mut last = done.try_borrow_mut_data()?;
        if number <= u64_at(&last, 0) {
            return Err(Fail::AlreadyDone.into());
        }
        // Used up before anything else runs (a failure below undoes it with the rest of the transaction).
        last[..8].copy_from_slice(&number.to_le_bytes());
    }
    let clock = Clock::get()?;
    if clock.slot > expiry {
        return Err(Fail::Expired.into());
    }
    if action != approved {
        return Err(Fail::WrongAction.into());
    }
    if pq_on(program_id, pq)?
        && !(fee <= INSTANT_FEE && stays_in_vault(target, authority, &inner[..n], checks, inner_data, wrap, sol.map(|s| s.0))?)
    {
        let seen = pq.try_borrow_data()?;
        if u64_at(&seen, 8) != number || seen[32..64] != action {
            return Err(Fail::NotQueued.into());
        }
        if checkpoint_slot(latest)? <= u64_at(&seen, 16) && clock.unix_timestamp.saturating_sub(u64_at(&seen, 24) as i64) < FALLBACK_SECONDS {
            return Err(Fail::NoCheckpointYet.into());
        }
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

    if linking {
        link(relayer, state, done, &inner[0])?;
    } else if setting {
        set_mode(program_id, relayer, state, pq, pq_seed, inner_data[0])?;
    } else {
        slice_invoke_signed(&Instruction { program_id: target.key(), data: inner_data, accounts: metas }, &infos[..n], &[Signer::from(&seeds)])?;
    }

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
