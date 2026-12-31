# BloxVault on EVM chains

One vault per user on each EVM chain, at the same address ending `1111`. **Local tests only. Not deployed, not audited.**

## What it does

- Receives anything: the native coin, any ERC-20, NFTs. Funds can arrive before the vault is created.
- Sends out anything, only with **two signatures over the same order**: the user's EVM wallet and their ML-DSA-44 key (the same key pair as the Solana vault).
- A leaked EVM private key cannot move the funds. Neither can a leaked ML-DSA key alone.
- An order binds the chain, the vault, a counter and an expiry, so it cannot be replayed or changed.
- Anyone can submit a signed order and pay the gas.
- No owner of ours, no upgrade, no pause. A new feature is a new order built by the client.

## Bridge to Solana

`sdk.mjs` builds the order:

- **USDC**: burn through Circle CCTP V2 to the vault's USDC account on Solana. Circle's Forwarding Service mints there, and creates the account when the order names the vault's owner address. On 31 December 2026 Circle quoted about 0.12 USDC plus 0.014% for X Layer to Solana with account creation.
- **Native coin**: swap to USDC on a DEX with a minimum output, then burn that minimum. Extra stays in the vault.
- Other tokens are not bridged. They can be withdrawn or swapped. This is a choice of the client, not a lock in the contract.

## Files

| File | |
|---|---|
| `src/BloxVault.sol` | The vault and the factory |
| `sdk.mjs` | Address mining, order signing, bridge calls |
| `test/run.mjs` | End to end on three local chains |
| `test/attack.mjs` | Attacks on the vault and the verifier |
| `vendor/ml-dsa-fv/` | ML-DSA-44 verifier bytecode from eth-act, proved in Lean 4 upstream |

```
npm install
npm test
```

## Tested locally (anvil)

`test/attack.mjs`, 17 tests: one key leaked, bit flips of both signatures and the key, wrong lengths, every change to a signed order, other vault and other chain, re-entry, a failing call, gas starving, random changes to whole transactions, replay and the mirrored ECDSA signature, a fake verifier, and the 47 upstream verifier vectors (14 valid, 33 invalid).

## Measured locally (anvil, Prague rules)

| Step | Gas |
|---|---|
| Set up a chain once (verifier, factory) | about 6.5M |
| Create a user's vault | about 894k |
| One signed order (send a token) | about 2.08M |
| Native swap and bridge, with stand-ins | about 2.09M, more with a real DEX and Circle |

## Not verified

- **No audit.** The proof upstream is about the verifier's bytes only. It says nothing about this vault or about the key and signing code on the client.
- Circle CCTP, the DEX and the tokens are stand-ins. Nothing has run on a real chain, and no transfer has reached Solana.
- DEX addresses per chain are not chosen. USDC addresses are listed for Ethereum, X Layer, Base, Arbitrum, Optimism and Polygon only.
- Robinhood Chain has no CCTP route here.
- The same address needs the same deployer and the same bytes on each chain.

## Know before using

- Losing **either** key locks the funds for good. There is no recovery.
- Changing the wallet or the ML-DSA key means a new address.
- Each order verifies an ML-DSA signature on-chain, so it costs far more gas than a normal transfer. Rollups add their own data fee.
- The wallet signs a hash, so it cannot show what the order does. The app has to show it.
- A token that returns `false` instead of reverting is not caught. Simulate before sending.
