//! Stands in for Jupiter in tests: takes wrapped SOL from the signer and pays out tokens from a pool.
//! Accounts: user (signer), user wrapped SOL, pool wrapped SOL, pool tokens, destination, pool authority, Token program.
//! Data: amount in u64 | amount out u64.
#![no_std]
use pinocchio::{
    account_info::AccountInfo,
    cpi::{slice_invoke, slice_invoke_signed},
    instruction::{AccountMeta, Instruction, Seed, Signer},
    no_allocator, nostd_panic_handler, program_entrypoint,
    program_error::ProgramError,
    pubkey::{find_program_address, Pubkey},
    ProgramResult,
};

program_entrypoint!(process, 16);
no_allocator!();
nostd_panic_handler!();

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [user, from, pool_in, pool_out, to, authority, token, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if data.len() != 16 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut transfer = [3u8; 9];
    transfer[1..].copy_from_slice(&data[..8]);
    let metas = [AccountMeta::writable(from.key()), AccountMeta::writable(pool_in.key()), AccountMeta::readonly_signer(user.key())];
    slice_invoke(&Instruction { program_id: token.key(), data: &transfer, accounts: &metas }, &[from, pool_in, user])?;
    transfer[1..].copy_from_slice(&data[8..]);
    let bump = [find_program_address(&[b"pool"], program_id).1];
    let seeds = [Seed::from(b"pool"), Seed::from(&bump)];
    let metas = [AccountMeta::writable(pool_out.key()), AccountMeta::writable(to.key()), AccountMeta::readonly_signer(authority.key())];
    slice_invoke_signed(&Instruction { program_id: token.key(), data: &transfer, accounts: &metas }, &[pool_out, to, authority], &[Signer::from(&seeds)])
}
