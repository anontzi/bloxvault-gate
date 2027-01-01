//! Creator fees of a coin launched from a vault.
//!
//! The coin is created on Pump.fun with its `creator` set to this program's address for that vault and mint, so no
//! wallet holds the fees and nobody can change who receives them through Pump. This program can do one thing with
//! them: split everything at that address, 80% to the vault and 20% to the platform. Anyone can call it.
//!
//! Instruction (no data):
//!   [fees ["fees", vault, mint] (writable), vault (writable), mint, platform (writable), system program]
use pinocchio::{
    ProgramResult,
    account_info::AccountInfo,
    instruction::{Seed, Signer},
    program_entrypoint, default_allocator, default_panic_handler,
    program_error::ProgramError,
    pubkey::{Pubkey, find_program_address},
};
use pinocchio_system::instructions::Transfer;

program_entrypoint!(process);
default_allocator!();
default_panic_handler!();

/// Where the platform's share goes. Set at build time.
const PLATFORM: Pubkey = pinocchio_pubkey::pubkey!("AvXkkxsFTniRzcDkRGi7jbmyqncrwbFuY3LdDSCb6n6n");
const VAULT_BPS: u128 = 8_000;

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [fees, vault, mint, platform, system] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if !data.is_empty() || platform.key() != &PLATFORM || system.key() != &pinocchio_system::ID {
        return Err(ProgramError::InvalidArgument);
    }
    let (address, bump) = find_program_address(&[b"fees", vault.key(), mint.key()], program_id);
    if fees.key() != &address {
        return Err(ProgramError::InvalidSeeds);
    }
    let total = fees.lamports();
    if total == 0 {
        return Err(ProgramError::InsufficientFunds);
    }
    let to_vault = (total as u128 * VAULT_BPS / 10_000) as u64;
    let bump = [bump];
    let seeds = [Seed::from(b"fees"), Seed::from(vault.key()), Seed::from(mint.key()), Seed::from(&bump)];
    let signer = [Signer::from(&seeds)];
    Transfer { from: fees, to: vault, lamports: to_vault }.invoke_signed(&signer)?;
    Transfer { from: fees, to: platform, lamports: total - to_vault }.invoke_signed(&signer)
}
