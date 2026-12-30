//! Stands in for a swap program in tests: accepts anything.
#![no_std]
use pinocchio::{account_info::AccountInfo, no_allocator, nostd_panic_handler, program_entrypoint, pubkey::Pubkey, ProgramResult};

program_entrypoint!(process, 64);
no_allocator!();
nostd_panic_handler!();

fn process(_: &Pubkey, _: &[AccountInfo], _: &[u8]) -> ProgramResult {
    Ok(())
}
