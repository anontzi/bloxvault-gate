//! Twenty billboard slots in Brainblox City, paid in $BBLX. Slot 0 is the videotron at the start point, slots 1 to 4
//! are videotrons and slots 5 to 19 are picture banners.
//!
//! An empty slot costs 100,000 (slot 0), 50,000 (videotrons) or 25,000 BBLX (banners), and all of it is burned. A taken
//! slot can be taken over for 1.25x the price last paid (`p`): the previous owner gets 1.12 p at once, 0.05 p is shared
//! equally by everyone who owned the slot before them, and the rest is burned. Former owners claim their share whenever
//! they like. With no former owner yet, the 0.05 p is burned too. The program holds only the unclaimed shares, in the
//! board's token account (the pot). A slot that is taken with a video also pays 0.1 SOL to the platform vault.
//!
//! Each slot has one certificate, a Metaplex Core asset in the collection "BrainBlox Billboards". It is made when the
//! slot is first taken, and it belongs to whoever holds the slot: a takeover moves it. It is frozen, so its owner can
//! not transfer or sell it; only this program moves it, as the permanent transfer delegate.
//!
//! Instructions:
//!   0 (create the board, the pot and the collection, once):
//!     [payer (signer, writable), board ["board"] (writable), system program, mint, pot (writable), token program,
//!      associated token program, collection ["collection"] (writable), Core program]
//!   1 (take a slot), data `1, slot u8, most u64, content [u8; 32], video u8`:
//!     [board (writable), owner (signer, writable), mint (writable), owner's BBLX account (writable),
//!      previous owner, previous owner's BBLX account (writable), token program, associated token program,
//!      system program, pot (writable), new seat (writable), previous owner's seat (writable),
//!      certificate ["nft", slot] (writable), collection (writable), Core program, platform vault (writable)]
//!     For an empty slot the two "previous owner" accounts are the owner's own and the previous seat is not used.
//!     `most` is the highest price the signer accepts, and `content` is the hash of what the slot shows.
//!   2 (claim), data `2`:
//!     [board, owner (signer, writable), mint, pot (writable), owner's BBLX account (writable), token program,
//!      associated token program, system program, seat (writable)...]
//!
//! One slot in the board account: owner [32], price paid u64, content hash [32], times taken u32,
//! reward per former owner so far u64, video u8.
//! A seat ["seat", slot, take u32] is one time someone owned a slot: owner [32], reward counted up to u64,
//! slot u8, take u32. It earns once its owner has been taken over.
extern crate alloc;
use alloc::vec::Vec;
use pinocchio::{
    ProgramResult,
    account_info::AccountInfo,
    cpi::{invoke, invoke_signed},
    default_allocator, default_panic_handler,
    instruction::{AccountMeta, Instruction, Seed, Signer},
    program_entrypoint,
    program_error::ProgramError,
    pubkey::{Pubkey, find_program_address},
    sysvars::{Sysvar, rent::Rent},
};
use pinocchio_system::instructions::{Allocate, Assign, Transfer};
use pinocchio_system::instructions::CreateAccount;

program_entrypoint!(process);
default_allocator!();
default_panic_handler!();

const MINT: Pubkey = pinocchio_pubkey::pubkey!("FTm1bfhjFwbecFL5EeFXb5hU6Rj6jnV72szmAMWFpump");
const TOKEN: Pubkey = pinocchio_pubkey::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022: Pubkey = pinocchio_pubkey::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA: Pubkey = pinocchio_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const CORE: Pubkey = pinocchio_pubkey::pubkey!("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
/// Where the video fee goes: the platform wallet. Tests build with their own through `BILLBOARD_PLATFORM`.
const PLATFORM: Pubkey = pinocchio_pubkey::from_str(match option_env!("BILLBOARD_PLATFORM") {
    Some(address) => address,
    None => "HUV9A9SNTegBpe9oz2z618CHQu9AT8S27wXCLLAFRVaL",
});
const VIDEO_FEE: u64 = 100_000_000; // 0.1 SOL
const VIDEOTRONS: usize = 5;
const NAME: &str = "BrainBlox Billboards";
const URI: &str = "https://vault-relay.brainblox.world/billboard/nft/";
const SLOTS: usize = 20;
const SLOT: usize = 32 + 8 + 32 + 4 + 8 + 1;
/// The price of an empty slot, in whole BBLX.
fn entry(slot: usize) -> u64 {
    match slot {
        0 => 100_000,
        s if s < VIDEOTRONS => 50_000,
        _ => 25_000,
    }
}
const SEAT: usize = 32 + 8 + 1 + 4;

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match data {
        [0] => create(program_id, accounts),
        [2] => claim(program_id, accounts),
        [3, slot] => certify(program_id, accounts, *slot as usize),
        [1, rest @ ..] if rest.len() == 42 => take(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn create(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [payer, board, system, mint, pot, token, ata, collection, core] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (address, bump) = find_program_address(&[b"board"], program_id);
    if board.key() != &address || system.key() != &pinocchio_system::ID {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump = [bump];
    let seeds = [Seed::from(b"board"), Seed::from(&bump)];
    sweep(board, payer, &[Signer::from(&seeds)])?;
    CreateAccount {
        from: payer,
        to: board,
        lamports: Rent::get()?.minimum_balance(SLOTS * SLOT),
        space: (SLOTS * SLOT) as u64,
        owner: program_id,
    }
    .invoke_signed(&[Signer::from(&seeds)])?;
    check_token(mint, token, ata, system)?;
    if pot.key() != &token_account(board.key(), token.key()) {
        return Err(ProgramError::InvalidSeeds);
    }
    make_token_account(payer, pot, board, mint, system, token)?;
    make_collection(program_id, payer, board, collection, system, core)
}

/// Lamports sent to an address before its account exists would stop the account from being made. Send them to the payer.
fn sweep(account: &AccountInfo, to: &AccountInfo, signers: &[Signer]) -> ProgramResult {
    if account.data_len() == 0 && account.lamports() > 0 {
        Transfer { from: account, to, lamports: account.lamports() }.invoke_signed(signers)?;
    }
    Ok(())
}

fn text(data: &mut Vec<u8>, parts: &[&str]) {
    let length: usize = parts.iter().map(|p| p.len()).sum();
    data.extend_from_slice(&(length as u32).to_le_bytes());
    for part in parts {
        data.extend_from_slice(part.as_bytes());
    }
}

fn make_collection(
    program_id: &Pubkey,
    payer: &AccountInfo,
    board: &AccountInfo,
    collection: &AccountInfo,
    system: &AccountInfo,
    core: &AccountInfo,
) -> ProgramResult {
    let (address, bump) = find_program_address(&[b"collection"], program_id);
    if collection.key() != &address || core.key() != &CORE {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump = [bump];
    let seeds = [Seed::from(b"collection"), Seed::from(&bump)];
    sweep(collection, payer, &[Signer::from(&seeds)])?;
    let mut d = Vec::with_capacity(160);
    d.push(21); // CreateCollectionV2
    text(&mut d, &[NAME]);
    text(&mut d, &[URI, "collection.json"]);
    d.extend_from_slice(&[0, 0]); // no plugins
    invoke_signed(
        &Instruction {
            program_id: &CORE,
            data: &d,
            accounts: &[
                AccountMeta::new(collection.key(), true, true),
                AccountMeta::readonly(board.key()),
                AccountMeta::new(payer.key(), true, true),
                AccountMeta::readonly(system.key()),
            ],
        },
        &[collection, board, payer, system],
        &[Signer::from(&seeds)],
    )
}

/// Make a slot's certificate before anyone rents it. The board holds it until the slot is taken. Anyone may pay for this.
fn certify(program_id: &Pubkey, accounts: &[AccountInfo], slot: usize) -> ProgramResult {
    let [board, payer, asset, collection, system, core] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if slot >= SLOTS || board.owner() != program_id || board.data_len() != SLOTS * SLOT || system.key() != &pinocchio_system::ID {
        return Err(ProgramError::InvalidArgument);
    }
    if asset.data_len() != 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    certificate(program_id, slot, payer, board, board, asset, collection, system, core)
}

/// Make the slot's certificate for its first holder, or move it to its new owner.
#[allow(clippy::too_many_arguments)]
fn certificate(
    program_id: &Pubkey,
    slot: usize,
    payer: &AccountInfo,
    owner: &AccountInfo,
    board: &AccountInfo,
    asset: &AccountInfo,
    collection: &AccountInfo,
    system: &AccountInfo,
    core: &AccountInfo,
) -> ProgramResult {
    let which = [slot as u8];
    let (address, bump) = find_program_address(&[b"nft", &which], program_id);
    if asset.key() != &address
        || collection.key() != &find_program_address(&[b"collection"], program_id).0
        || core.key() != &CORE
    {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump = [bump];
    let seeds = [Seed::from(b"nft"), Seed::from(&which), Seed::from(&bump)];
    let (_, board_bump) = find_program_address(&[b"board"], program_id);
    let board_bump = [board_bump];
    let board_seeds = [Seed::from(b"board"), Seed::from(&board_bump)];
    if asset.data_len() != 0 {
        return invoke_signed(
            &Instruction {
                program_id: &CORE,
                data: &[14, 0], // TransferV1
                accounts: &[
                    AccountMeta::writable(asset.key()),
                    AccountMeta::readonly(collection.key()),
                    AccountMeta::new(payer.key(), true, true),
                    AccountMeta::readonly_signer(board.key()),
                    AccountMeta::readonly(owner.key()),
                    AccountMeta::readonly(system.key()),
                    AccountMeta::readonly(core.key()),
                ],
            },
            &[asset, collection, payer, board, owner, system, core],
            &[Signer::from(&board_seeds)],
        );
    }
    sweep(asset, payer, &[Signer::from(&seeds)])?;
    let n = slot + 1;
    let digits = [b'0' + (n / 10) as u8, b'0' + (n % 10) as u8];
    let number = core::str::from_utf8(if n < 10 { &digits[1..] } else { &digits[..] }).unwrap();
    let mut d = Vec::with_capacity(160);
    d.extend_from_slice(&[20, 0]); // CreateV2, kept in an account
    text(&mut d, &["BrainBlox Billboard #", number]);
    text(&mut d, &[URI, number, ".json"]);
    // two plugins, both run by the update authority: frozen for good, and moved only by this program
    d.extend_from_slice(&[1, 2, 0, 0, 0]);
    d.extend_from_slice(&[5, 1, 1, 2]); // PermanentFreezeDelegate { frozen: true }
    d.extend_from_slice(&[7, 1, 2]); // PermanentTransferDelegate
    d.push(0); // no external plugins
    invoke_signed(
        &Instruction {
            program_id: &CORE,
            data: &d,
            accounts: &[
                AccountMeta::new(asset.key(), true, true),
                AccountMeta::writable(collection.key()),
                AccountMeta::readonly_signer(board.key()),
                AccountMeta::new(payer.key(), true, true),
                AccountMeta::readonly(owner.key()),
                AccountMeta::readonly(core.key()),
                AccountMeta::readonly(system.key()),
                AccountMeta::readonly(core.key()),
            ],
        },
        &[asset, collection, board, payer, owner, core, system, core],
        &[Signer::from(&seeds), Signer::from(&board_seeds)],
    )
}

fn check_token(mint: &AccountInfo, token: &AccountInfo, ata: &AccountInfo, system: &AccountInfo) -> ProgramResult {
    if mint.key() != &MINT
        || (token.key() != &TOKEN && token.key() != &TOKEN_2022)
        || mint.owner() != token.key()
        || ata.key() != &ATA
        || system.key() != &pinocchio_system::ID
    {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}

fn token_account(owner: &Pubkey, token: &Pubkey) -> Pubkey {
    find_program_address(&[owner, token, &MINT], &ATA).0
}

/// The associated token program checks that `account` is `owner`'s BBLX account, and makes it if it is not there.
fn make_token_account(
    payer: &AccountInfo,
    account: &AccountInfo,
    owner: &AccountInfo,
    mint: &AccountInfo,
    system: &AccountInfo,
    token: &AccountInfo,
) -> ProgramResult {
    invoke(
        &Instruction {
            program_id: &ATA,
            data: &[1],
            accounts: &[
                AccountMeta::new(payer.key(), true, true),
                AccountMeta::new(account.key(), true, false),
                AccountMeta::readonly(owner.key()),
                AccountMeta::readonly(mint.key()),
                AccountMeta::readonly(system.key()),
                AccountMeta::readonly(token.key()),
            ],
        },
        &[payer, account, owner, mint, system, token],
    )
}

fn transfer(
    accounts: [&AccountInfo; 4], // from, mint, to, authority
    token: &AccountInfo,
    amount: u64,
    decimals: u8,
    signers: &[Signer],
) -> ProgramResult {
    let [from, mint, to, authority] = accounts;
    let mut d = [0u8; 10];
    d[0] = 12; // TransferChecked
    d[1..9].copy_from_slice(&amount.to_le_bytes());
    d[9] = decimals;
    invoke_signed(
        &Instruction {
            program_id: token.key(),
            data: &d,
            accounts: &[
                AccountMeta::writable(from.key()),
                AccountMeta::readonly(mint.key()),
                AccountMeta::writable(to.key()),
                AccountMeta::readonly_signer(authority.key()),
            ],
        },
        &[from, mint, to, authority],
        signers,
    )
}

fn take(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [board, owner, mint, from, previous, to, token, ata, system, pot, seat, old_seat, asset, collection, core, platform] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data[0] as usize;
    let most = u64::from_le_bytes(data[1..9].try_into().unwrap());
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    // Only the one board: a seat is also owned by this program and must not pass for it.
    if slot >= SLOTS || board.owner() != program_id || board.data_len() != SLOTS * SLOT {
        return Err(ProgramError::InvalidArgument);
    }
    let video = data[41];
    if video > 1 {
        return Err(ProgramError::Custom(4)); // the flag is 0 or 1
    }
    if platform.key() != &PLATFORM {
        return Err(ProgramError::InvalidArgument);
    }
    check_token(mint, token, ata, system)?;
    if pot.key() != &token_account(board.key(), token.key()) {
        return Err(ProgramError::InvalidSeeds);
    }
    let decimals = mint.try_borrow_data()?[44];
    let at = slot * SLOT;
    let (holder, paid, takes, mut acc) = {
        let b = board.try_borrow_data()?;
        let holder: Pubkey = b[at..at + 32].try_into().unwrap();
        let paid = u64::from_le_bytes(b[at + 32..at + 40].try_into().unwrap());
        let takes = u32::from_le_bytes(b[at + 72..at + 76].try_into().unwrap());
        (holder, paid, takes, u64::from_le_bytes(b[at + 76..at + 84].try_into().unwrap()))
    };
    let (price, back) = if paid == 0 {
        (entry(slot).checked_mul(10u64.pow(decimals as u32)).ok_or(ProgramError::ArithmeticOverflow)?, 0)
    } else {
        // 1.25x to take it over, of which 1.12x goes to the previous owner
        let price = paid.checked_add(paid / 4).ok_or(ProgramError::ArithmeticOverflow)?;
        let back = (paid / 25).checked_mul(3).and_then(|x| paid.checked_add(x));
        (price, back.ok_or(ProgramError::ArithmeticOverflow)?)
    };
    if price > most {
        return Err(ProgramError::Custom(1)); // the slot costs more than the signer accepted
    }
    // 0.05 p for those who owned the slot before the previous owner, in equal parts. Rounding is burned.
    let mut shared = 0;
    if back > 0 {
        if previous.key() != &holder {
            return Err(ProgramError::InvalidArgument);
        }
        if owner.key() == &holder {
            return Err(ProgramError::Custom(2)); // the slot is already yours
        }
        // Made again if they closed it, so closing it can not lock a slot.
        make_token_account(owner, to, previous, mint, system, token)?;
        transfer([from, mint, to, owner], token, back, decimals, &[])?;
        let former = (takes - 1) as u64;
        if former > 0 {
            let each = paid / 20 / former;
            shared = each * former;
            acc = acc.checked_add(each).ok_or(ProgramError::ArithmeticOverflow)?;
            if shared > 0 {
                transfer([from, mint, pot, owner], token, shared, decimals, &[])?;
            }
        }
        // The previous owner joins the former owners from here on.
        if old_seat.owner() != program_id || old_seat.data_len() != SEAT {
            return Err(ProgramError::InvalidArgument);
        }
        let mut s = old_seat.try_borrow_mut_data()?;
        if s[..32] != holder || s[40] != slot as u8 || s[41..45] != takes.to_le_bytes() {
            return Err(ProgramError::InvalidArgument);
        }
        s[32..40].copy_from_slice(&acc.to_le_bytes());
    }
    make_seat(program_id, owner, seat, system, slot as u8, takes + 1)?;
    let mut d = [0u8; 10];
    d[0] = 15; // BurnChecked
    d[1..9].copy_from_slice(&(price - back - shared).to_le_bytes());
    d[9] = decimals;
    invoke_signed(
        &Instruction {
            program_id: token.key(),
            data: &d,
            accounts: &[
                AccountMeta::writable(from.key()),
                AccountMeta::writable(mint.key()),
                AccountMeta::readonly_signer(owner.key()),
            ],
        },
        &[from, mint, owner],
        &[],
    )?;
    if video == 1 {
        Transfer { from: owner, to: platform, lamports: VIDEO_FEE }.invoke()?;
    }
    certificate(program_id, slot, owner, owner, board, asset, collection, system, core)?;
    let mut b = board.try_borrow_mut_data()?;
    b[at..at + 32].copy_from_slice(owner.key());
    b[at + 32..at + 40].copy_from_slice(&price.to_le_bytes());
    b[at + 40..at + 72].copy_from_slice(&data[9..41]);
    b[at + 72..at + 76].copy_from_slice(&(takes + 1).to_le_bytes());
    b[at + 76..at + 84].copy_from_slice(&acc.to_le_bytes());
    b[at + 84] = video;
    Ok(())
}

fn make_seat(
    program_id: &Pubkey,
    owner: &AccountInfo,
    seat: &AccountInfo,
    system: &AccountInfo,
    slot: u8,
    take: u32,
) -> ProgramResult {
    let (number, which) = (take.to_le_bytes(), [slot]);
    let (address, bump) = find_program_address(&[b"seat", &which, &number], program_id);
    if seat.key() != &address || system.key() != &pinocchio_system::ID {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump = [bump];
    let seeds = [Seed::from(b"seat"), Seed::from(&which), Seed::from(&number), Seed::from(&bump)];
    // Not CreateAccount: it fails if anyone has sent lamports here, which would lock the slot.
    let rent = Rent::get()?.minimum_balance(SEAT);
    if seat.lamports() < rent {
        Transfer { from: owner, to: seat, lamports: rent - seat.lamports() }.invoke()?;
    }
    Allocate { account: seat, space: SEAT as u64 }.invoke_signed(&[Signer::from(&seeds)])?;
    Assign { account: seat, owner: program_id }.invoke_signed(&[Signer::from(&seeds)])?;
    let mut s = seat.try_borrow_mut_data()?;
    s[..32].copy_from_slice(owner.key());
    s[40] = slot;
    s[41..45].copy_from_slice(&number);
    Ok(())
}

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [board, owner, mint, pot, to, token, ata, system, seats @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (address, bump) = find_program_address(&[b"board"], program_id);
    if board.key() != &address || board.owner() != program_id {
        return Err(ProgramError::InvalidSeeds);
    }
    check_token(mint, token, ata, system)?;
    if pot.key() != &token_account(board.key(), token.key()) {
        return Err(ProgramError::InvalidSeeds);
    }
    let mut due = 0u64;
    for seat in seats {
        if seat.owner() != program_id || seat.data_len() != SEAT {
            return Err(ProgramError::InvalidArgument);
        }
        let mut s = seat.try_borrow_mut_data()?;
        let slot = s[40] as usize;
        if s[..32] != *owner.key() || slot >= SLOTS {
            return Err(ProgramError::InvalidArgument);
        }
        let b = board.try_borrow_data()?;
        let at = slot * SLOT;
        let takes = u32::from_le_bytes(b[at + 72..at + 76].try_into().unwrap());
        if u32::from_le_bytes(s[41..45].try_into().unwrap()) >= takes {
            continue; // still the owner: nothing to share yet
        }
        let acc = u64::from_le_bytes(b[at + 76..at + 84].try_into().unwrap());
        due += acc - u64::from_le_bytes(s[32..40].try_into().unwrap());
        s[32..40].copy_from_slice(&acc.to_le_bytes());
    }
    if due == 0 {
        return Err(ProgramError::Custom(3)); // nothing to claim
    }
    let decimals = mint.try_borrow_data()?[44];
    make_token_account(owner, to, owner, mint, system, token)?;
    let bump = [bump];
    let seeds = [Seed::from(b"board"), Seed::from(&bump)];
    transfer([pot, mint, to, board], token, due, decimals, &[Signer::from(&seeds)])
}
