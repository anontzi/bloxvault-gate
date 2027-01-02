# BloxVault on EVM chains

One vault per user on each EVM chain, at the same address ending `1111`. **Deployed on X Layer mainnet, not audited.** Keep amounts small.

## X Layer mainnet

Deployed on 31 December 2026. Not audited. The factory owner has not renounced, so it can still change the code of every vault and move what they hold.

| Contract | Address |
| --- | --- |
| Factory | `0x9aCE96C187bE1d4146fEd83047168b57339dd0ba` |
| Vault code | `0xd50AE79FD283E07776B641d5d61eE01D2BD68d98` |
| ML-DSA verifier | `0x1dD717AB2cC4C01C7Fa26ed1B0e4e99aB3850260` |
| Factory owner | `0xb66ff4Dd1D9843384f84f093fcFfE45a57DF4ddF` |

A test vault was created there. An order with a wrong ML-DSA signature was refused and one with both signatures ran ([transaction](https://www.oklink.com/xlayer/tx/0x32485d9bdf95dc97c4717bc7979a0b58ce2409eaa4a326e33d349443b1e68bbb)). The USDC bridge has run both ways (31 December 2026): 1 USDC left the Solana vault, 0.949389 [arrived](https://www.oklink.com/xlayer/tx/0xfa1cfed922f6e6cbbb06860851a149164c55bca312992f36857f6f48aeee9fba) in the test vault, and [sent back](https://www.oklink.com/xlayer/tx/0x92fb03327ff8bec88b819969387d459a243fb03597369e1997dd53c18685ed5d), 0.852603 [arrived](https://solscan.io/tx/5Ei7bLDBVSw3btqXSVqGEwjxRJ2wtobGTh8PE19KcBB8vLRfDkqphg1KYhkdPxWucnk5fgUBMhEmF4VCCdY7yMAo) on Solana. Native coin swap and bridge has not run there.

A perps long paid with USDC from an X Layer vault, on mainnet (31 December 2026), run from the terminal: 15 USDC [left the Solana vault](https://solscan.io/tx/57dbRJkFwMo36KnDWdPjwX4h3N1risK4cECPH915YyeT2yTTrYGHcrszkDuybrsV6DZt75xPrKfsEp3CbSax8uBK), [arrived on X Layer](https://www.oklink.com/xlayer/tx/0xb7e2d978973c035901631dc2ae7640301b66ab72eb4911d296122217e530945f), was [bridged back](https://www.oklink.com/xlayer/tx/0x62e8cf84fc772f336e0db1130d715abced62d492446cb12f80e504a227b90b99) and [arrived on Solana](https://solscan.io/tx/5YoCMf1DZek4MJStDsFLfTqNAw3jrgUXpn7WDfT7TcprqmFNKdgkkk9ccRBz9fx66UEEjkxUERWyJtYaUKTP8fgV) as 14.839449. The vault then [asked to open](https://solscan.io/tx/19ykecr94hDRazCevBX3qF9YLUgLyB7J5goPVyKNmeP339j3RLVrjUaMuiJ8PArvmc25mJqiad8bhUoVFi1JTCS) a $12 long on $10.50, Jupiter [filled it](https://solscan.io/tx/3KufK1BSvNNXSnFva9UnxynQWkgeys2nNfXQkiWnevqW37QUMWSFVVMVRp8WgCV7qd79hd5VrgYtH8UwjaFNdges), the vault [asked to close](https://solscan.io/tx/23ccXaogveKdfYPa2cf2b4jvWL3CCPRrSGgEAFU1rTGkTuas3RJ3DQ7fKJHXNB6WbCisP1JrwwULwXo9ip2xpfA1) and Jupiter [closed it](https://solscan.io/tx/5E6HXir5KtiuqTcZvnNxLDDTGQDq6P9uZcmNWR5QDCCQvpbmAUFCY4pkxtVG4sDjCeXmMHGCiLkYoYHYmjEqdueK).

## What it does

- Receives anything: the native coin, any ERC-20, NFTs. Funds can arrive before the vault is created.
- Sends out anything, only with **two signatures over the same order**: the user's EVM wallet and their ML-DSA-44 key (the same key pair as the Solana vault).
- A leaked EVM private key cannot move the funds. Neither can a leaked ML-DSA key alone.
- An order binds the chain, the vault, a counter, an expiry and a fee, so it cannot be replayed or changed.
- Anyone can submit a signed order and pay the gas. The sender is paid the signed fee in the native coin, after the calls.
- **Upgradeable for now.** Every vault is a small proxy that runs the code its factory points at. See below.

## Upgrades, until we renounce

While the factory has an owner, the owner can replace the code of every vault with one call (`upgrade`). This is there to fix bugs before real use.

- **The owner is trusted completely.** New code can do anything with a vault's funds, without the user's signatures. Whoever holds the owner key can do that, including a thief who steals it.
- An upgrade keeps each vault's address, funds, keys and order counter. Vaults created before and after it run the same, newest code.
- `renounce` removes the owner for good. After that nobody can change the code.
- There is no pause and no delay on an upgrade. Check `owner()` on the factory: it is zero once renounced.

## Two ways to run an order

- **Self-sign:** sign a fee of zero and send `execute` yourself. You need the native coin for gas.
  In `browser.mjs` this works three ways: the wallet sends it; a wallet that can sign but not switch to the chain signs while a gas account made from the 24 words sends it; or, with no wallet, both keys come from the 24 words (a different vault address). The gas account holds gas money only and signs no order; `sweep(keep)` moves anything above `keep` from it into the vault.
- **Post to the yard:** sign a fee and post the whole call as memos on Solana Edgenet (`yard.mjs`, two parts for a simple send). Anyone can send it and keep the fee. A changed or missing part is no order.

The Solana relayer also starts this runner when `EVM_RUNNER_KEY` is set. `watch.mjs` is a runner for one chain. It takes orders only from vaults made by the factory, and only when the fee covers the gas:

```
CHAIN_ID=196 RPC_URL=<rpc> FACTORY=<factory> RUNNER_KEY=<key> node evm/watch.mjs
```

A posted order stays good until its expiry or until another order of the same vault runs. The fee is paid in the native coin, so a vault with none can only be run by its owner.

## Bridge to Solana

`sdk.mjs` builds the order:

- **USDC**: burn through Circle CCTP V2 to the vault's USDC account on Solana. Circle's Forwarding Service mints there, and creates the account when the order names the vault's owner address. On 31 December 2026 Circle quoted about 0.12 USDC plus 0.014% for X Layer to Solana with account creation.
- **Native coin**: swap to USDC on a DEX with a minimum output, then burn that minimum. Extra stays in the vault.
- Other tokens are not bridged. They can be withdrawn or swapped. This is a choice of the client, not a lock in the contract.

## Files

| File | |
|---|---|
| `src/BloxVault.sol` | The vault proxy, the vault code and the factory |
| `sdk.mjs` | Address mining, order signing, bridge calls |
| `test/run.mjs` | End to end on three local chains |
| `test/attack.mjs` | Attacks on the vault and the verifier |
| `yard.mjs`, `watch.mjs` | Post an order to the yard, and run posted orders |
| `test/yard.mjs` | The yard end to end on a local chain |
| `test/selfsign.mjs` | Self-sign with 24 words only, and with a wallet that can not switch chain |
| `vendor/ml-dsa-fv/` | ML-DSA-44 verifier bytecode from eth-act, proved in Lean 4 upstream |

```
npm install
npm test
```

## Tested locally (anvil)

`test/attack.mjs`, 18 tests: one key leaked, bit flips of both signatures and the key, wrong lengths, every change to a signed order, other vault and other chain, re-entry, a failing call, gas starving, random changes to whole transactions, replay and the mirrored ECDSA signature, a fake verifier, the bare code, upgrade and renounce rights, and the 47 upstream verifier vectors (14 valid, 33 invalid).

## Measured locally (anvil, Prague rules)

| Step | Gas |
|---|---|
| Set up a chain once (verifier, vault code, factory) | about 6.8M |
| Create a user's vault | about 188k |
| One signed order (send a token) | about 2.10M |
| Native swap and bridge, with stand-ins | about 2.10M, more with a real DEX and Circle |

## Not verified

- **No audit.** The proof upstream is about the verifier's bytes only. It says nothing about this vault or about the key and signing code on the client.
- Circle CCTP, the DEX and the tokens are stand-ins. Nothing has run on a real chain, and no transfer has reached Solana.
- DEX addresses per chain are not chosen. USDC addresses are listed for Ethereum, X Layer, Base, Arbitrum, Optimism and Polygon only.
- Robinhood Chain has no CCTP route here.
- The same address needs the same deployer, the same bytes and the same first owner and code on each chain.
- Each chain has its own factory, so an upgrade or a renounce is done on every chain.

## Know before using

- Losing **either** key locks the funds for good. There is no recovery.
- Changing the wallet or the ML-DSA key means a new address.
- Each order verifies an ML-DSA signature on-chain, so it costs far more gas than a normal transfer. Rollups add their own data fee.
- The wallet signs a hash, so it cannot show what the order does. The app has to show it.
- A token that returns `false` instead of reverting is not caught. Simulate before sending.
