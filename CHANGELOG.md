# Changelog

## 2 January 2027: the relayer can run X Layer orders

- With `EVM_RUNNER_KEY` set, `relayer/relayer.mjs` also runs posted X Layer orders. Without it nothing changes.

## 2 January 2027: X Layer gas leftover goes to the vault

- `sweep(keep)` in the EVM web SDK moves the native coin above `keep` from the gas account into the vault.

## Perps: ETH and BTC markets (2 January 2027)

- The SDK orders SOL, ETH and BTC positions on Jupiter Perps (`market`, SOL by default). `perps()` also lists every open position. ETH and BTC are not tried on mainnet yet.

## 2 January 2027: one top-up to start a vault

- `create` asks for 0.11 SOL and moves 0.02 SOL into the new vault.

## Billboards and launch relayer (2 January 2027)
- Billboard program, SDK, tests and relayer storage for 20 slots paid in $BBLX, each with a locked Metaplex Core certificate.
- The relayer serves ready coin addresses ending in `BLoX` (`GET /launch/mint`), which `launch` needs, and market caps in the coin list.
- The platform share of creator fees and the billboard video fee go to the platform's own BloxVault, `HUV9A9SNTegBpe9oz2z618CHQu9AT8S27wXCLLAFRVaL`. The launch fee program was upgraded on mainnet for this, as a [verified build](https://verify.osec.io/status/CXFbtTkYgk9SHP5AL3jVm3BjacNtdCf2JGmKqndnsmVJ) of commit `deeb926`.
- The certificates say "BrainBlox World", and the Jupiter certificate uses a dark badge.
- The billboard program is on Solana mainnet at `DzJ4X7mrMsDsH9ZuqZnQSmxjsabcEqCQjjJGj2Mxd39v`, a [verified build](https://verify.osec.io/status/DzJ4X7mrMsDsH9ZuqZnQSmxjsabcEqCQjjJGj2Mxd39v) of the same commit. The board was opened on 2 January 2027 with 20 empty slots (`CNi2L9s48Qv9FGFNuDrhpHXwixfecp45napRUN5rjZTz`), and all 20 certificates are made, in the collection `3nqtTTfJCYo4uwVsYgqustXath7QBgTUAJB1RMsjmSk3`. The web app has no billboard screen yet. Not audited.

## Swaps: one retry, then your choice of slippage (2 January 2027, SDK)
- A swap that fails because the price moved is tried once more at a new price with the same 1% limit. The new minimum can be at most 1% under the one first shown.
- If it still fails, the caller can ask `price` for a wider limit, up to 5% (`swapWithRetry`, `isSlippage`, `MAX_SLIPPAGE_BPS`).

## Unreleased

- Vector approvals: a vault can have ML-DSA-44 checked by Blueshift's Vector program. New executor instructions `approve` (3), `open` for such a vault (4) and `close` (5), and a setting order that moves an existing vault over (same address, same funds). The vault's record grows from 8 to 128 bytes; `execute` is unchanged. New vaults from the terminal tool use it. The Lean proofs do not cover this path. Tested in LiteSVM and on mainnet against a test copy of the executor. Live on the main executor since 2 January 2027, as a verified build of commit `1943bce`, with the relayer updated. Not audited.
- Terminal tool: `create` now finishes a half-made vault instead of asking for the full opening cost again.
- Terminal tool (`npm run vault`, `tools/bloxvault.mjs`): make a vault, status, send, close and sweep, plus optional swap, Jupiter Perps, USDC bridge to X Layer, coin launch and creator fees, and a separate X Layer vault (`xlayer`: create, send, bridge back to Solana), tested on a local chain. Make, send, swap, and a perps long and close have been run with the tool on Solana mainnet. The 24 words are the same as in the app; the seed is kept encrypted with a password. Every order asks before it signs. Vault, send and swap are tested in LiteSVM.
- `sdk/launch.mjs`: coins get an address ending in `BLoX` from the server, and creator fees are also collected after a coin graduates to PumpSwap.
- Launch: a Pump.fun coin from a vault with one order (`sdk/launch.mjs`). Creator fees go to a fee program (`launch-fees/`, on mainnet at `CXFbtTkYgk9SHP5AL3jVm3BjacNtdCf2JGmKqndnsmVJ`, upgradeable, not audited) that splits them 80% to the vault and 20% to the platform. The relayer can keep coin logos and files and list launched coins (`relayer/launch-files.mjs`). No coin has been launched on mainnet yet.
- `evm/browser.mjs`: self-sign without a wallet on X Layer (`wordsWallet`) and with a wallet that can not switch chain (a separate gas account from the 24 words pays). Local tests only (`test/selfsign.mjs`).
- Checkpoint mode (opt-in per vault, off by default): orders that move funds out wait for a newer Afterglow checkpoint or 24 hours; Jupiter swaps into the vault and Jupiter Perps requests do not. New executor instruction `queue`, and `execute` takes two more accounts, so the SDK, relayer and web bundle must be released together with the program. Explorer metadata for the three programs (`tools/make-metadata.mjs`: IDL and security.txt). The mainnet executor is now a verified build of commit `86a5b85`. New `mainnet` cargo feature with the mainnet addresses built in, for reproducible builds. Executor upgraded on Solana mainnet on 1 January 2027; one send from a test vault run with it, mode off. After the verified build replaced that binary, another test vault made [one SOL send](https://solscan.io/tx/3JZgUbPTFrzUAfSg9vM9ad4b9dnrU7emUSJFwUZJyTSr4tJeeYaBphBJzkAGF1qZAK3pFjYThNqE7Zi8JedUYUeB) with it, mode off; a token send was not retried. The mode itself is tested locally only. Not proven, not audited.
- Percolator round 17 (31 December 2026): the vault test (open an account, deposit, go long, close, withdraw) passed 5 of 5 in LiteSVM on the round 17 core program dumped from mainnet, unchanged. The market and price were the test's own, so no live market was tried.
- A perps long paid with USDC from an X Layer vault, on mainnet (31 December 2026), run from the terminal: 15 USDC [left the Solana vault](https://solscan.io/tx/57dbRJkFwMo36KnDWdPjwX4h3N1risK4cECPH915YyeT2yTTrYGHcrszkDuybrsV6DZt75xPrKfsEp3CbSax8uBK), [arrived on X Layer](https://www.oklink.com/xlayer/tx/0xb7e2d978973c035901631dc2ae7640301b66ab72eb4911d296122217e530945f), was [bridged back](https://www.oklink.com/xlayer/tx/0x62e8cf84fc772f336e0db1130d715abced62d492446cb12f80e504a227b90b99) and [arrived on Solana](https://solscan.io/tx/5YoCMf1DZek4MJStDsFLfTqNAw3jrgUXpn7WDfT7TcprqmFNKdgkkk9ccRBz9fx66UEEjkxUERWyJtYaUKTP8fgV) as 14.839449. The vault then [asked to open](https://solscan.io/tx/19ykecr94hDRazCevBX3qF9YLUgLyB7J5goPVyKNmeP339j3RLVrjUaMuiJ8PArvmc25mJqiad8bhUoVFi1JTCS) a $12 long on $10.50, Jupiter [filled it](https://solscan.io/tx/3KufK1BSvNNXSnFva9UnxynQWkgeys2nNfXQkiWnevqW37QUMWSFVVMVRp8WgCV7qd79hd5VrgYtH8UwjaFNdges), the vault [asked to close](https://solscan.io/tx/23ccXaogveKdfYPa2cf2b4jvWL3CCPRrSGgEAFU1rTGkTuas3RJ3DQ7fKJHXNB6WbCisP1JrwwULwXo9ip2xpfA1) and Jupiter [closed it](https://solscan.io/tx/5E6HXir5KtiuqTcZvnNxLDDTGQDq6P9uZcmNWR5QDCCQvpbmAUFCY4pkxtVG4sDjCeXmMHGCiLkYoYHYmjEqdueK).
- First USDC bridge round trip on mainnet (31 December 2026): 1 USDC left the Solana vault ([burn](https://solscan.io/tx/2Hpc1HDb5m8UBxJhStTJ2TQA3NFmyNC3Abr5TLhkrpqhhmEoSuGooNa8kEJuAQyCgYAd95ZRS9hfYrCpog72To6)), 0.949389 [arrived](https://www.oklink.com/xlayer/tx/0xfa1cfed922f6e6cbbb06860851a149164c55bca312992f36857f6f48aeee9fba) in an X Layer vault, and [sent back](https://www.oklink.com/xlayer/tx/0x92fb03327ff8bec88b819969387d459a243fb03597369e1997dd53c18685ed5d), 0.852603 [arrived](https://solscan.io/tx/5Ei7bLDBVSw3btqXSVqGEwjxRJ2wtobGTh8PE19KcBB8vLRfDkqphg1KYhkdPxWucnk5fgUBMhEmF4VCCdY7yMAo) in the Solana vault. The difference is Circle's fees.
- Perps (`sdk/perps.mjs` and the vault engine): open and close a long or short on SOL through Jupiter Perps, signed like every other order. Long and short tested on a local copy of mainnet with Jupiter's program and a stand-in keeper. A short and a long have each been opened and closed on mainnet.
- First long on Jupiter Perps from a vault on mainnet: $12 of SOL on $10.50 of USDC, entry $62.40, [open request](https://solscan.io/tx/5TvbZ9bNHhWE7gRuAkRrG2XMtSX4yC7PQoXK74hCEenQC1E7aydboeepaRRcXkc8foaEKgG9Q53giVDKeTPFPTFV) and [close request](https://solscan.io/tx/3epUQMPiTbR94ZbsWsdft5UTACGpdmfAVzZsECmdTt1UiQpb4iyUS55LJFWg4CBQHQ82UA3ySNtymVC4mif7niXF). The keeper [filled the open](https://solscan.io/tx/5AthJoBZ2YapzYLPu35WSaNb2Swcc4XM6Kr7KHUv4kyxHp2kUuEM4HAWwN9Duo4FhmBUqXaGuSo6kRV159PaCbHK) and [the close](https://solscan.io/tx/2xAsTQQaUk8u24ZdjCMz8nj9Lsy1h1CJxQTMSSHppcZtYBjdHgzRpAXauR8r5Evh5wZRt47z9byvAg7p3g8ouJ7f), and the vault's USDC went from 10.78 to 10.74.
- `evm/`: deployed to X Layer mainnet (factory `0x9aCE96C187bE1d4146fEd83047168b57339dd0ba`, upgradeable by its owner, not audited). A test vault was created and ran one order with both signatures.
- `evm/browser.mjs`: what a web app uses to drive an EVM vault with a browser wallet and the 24 words, bundled to `web/bloxvault-evm.js`. The EVM client no longer needs Node's `Buffer`. Local tests only.
- Bridge from the Solana vault to an EVM address: USDC is burned through Circle CCTP V2 in one approved order and minted by Circle's Forwarding Service. No program change. Tested against Circle's programs locally, then run on mainnet.
- `evm/`: vaults are now proxies that run the code their factory points at, so bugs can be fixed for every vault at the same address. Until the factory owner renounces, that owner can change the code and move funds. A vault now costs about 188k gas to create (was 894k). Local tests only.
- Open relay yard: each order can be run by its owner or posted to a yard on Solana Edgenet for anyone to run. The relayer now watches the yard. Local tests only.
- `evm/`: an order can carry a fee for whoever sends it, inside what both keys sign (order format v2), and EVM orders can be posted to the same yard. Runner: `evm/watch.mjs`. Local tests only.
- EVM to Solana bridge order: Circle's Forwarding Service can now create the vault's USDC account, with a fee ceiling from Circle's quote. Local tests only.
- Vault engine (`sdk/vault3.mjs`): open, send, swap, close and take back leftover setup SOL, from the 24 words. Browser bundle (`web/bloxvault3.js`, built by `tools/build-web.mjs`). Local tests only.
- Relayer (`relayer/`) and its client helper (`sdk/client.mjs`): carries out signed orders and pays their fee, and can not be made to spend its own funds. Local tests only.
- `evm/`: a user vault for EVM chains at an address ending `1111`. Any token in; out only with the EVM wallet and ML-DSA-44 signatures; ML-DSA checked by eth-act's Lean-proved verifier (proof rebuilt here); USDC and native bridge to Solana through CCTP. Local tests only, not deployed, not audited.

- First perps round trip on mainnet: a vault opened and closed a $12 SOL short on Jupiter Perps with ML-DSA signed requests, and about $10.48 of the $10.50 came back.
- README: the Percolator link now points to `percolator-lean`, which the test uses.
- First swap from a vault on mainnet: 0.005 SOL to USDC through Jupiter, one ML-DSA signed order, 69 BBLX burned.
- Opening a vault now buys its BBLX: 0.02 SOL through Jupiter, with 5% slippage checked on chain against the BBLX pool. The mainnet executor is upgraded to it.
- Ran the 0.1 SOL vault setup on mainnet: rent, a 0.02 SOL BBLX buy into the vault, then one order with its burn.
- First mainnet order from a test vault: ML-DSA verified on chain, balance floor checked, 69 BBLX burned.
- Deployed the gate, executor and balance guard to Solana mainnet (upgradeable, not audited, no live vault yet). Addresses are in the README.
- `upstream/lsj-replay-key/`: a replay check patch and test for `lean-svm-jit`.
- `multisig/`: a 2-of-3 ML-DSA-44 SOL multisig on lean-svm, with tests and two proofs. Experiment, not deployed.
- The vault state is 20,664 bytes (was 36,560). The ML-DSA workspace moved to a scratch account that one deployment shares and that is zeroed before every use; `prepare`, `approve` and `close` take it as their last account.
- Every executed order burns 69 BBLX from the vault.
- README: roadmap (mainnet deploy, then swaps, perps and the X Layer bridge; LP farming, lending and privacy later).
- README: BBLX is at the core. The app (in progress) buys 0.02 SOL of BBLX into each new vault.
- New `close` instruction (both signatures), proven `close_needs_both`.


- Signed balance floors, checked by a second Lean program (`lean/Guard.lean`) with proofs for tokens and SOL.
- Percolator test: the vault opens an account, deposits, goes long, closes and withdraws.
- The executor wraps and unwraps native SOL as part of the signed action. The order hash now covers both.
- Ran Jupiter swaps from the vault on a copy of mainnet (Raydium CLMM, Whirlpool).
- The executor lists up to 48 accounts (was 24, too few for real Jupiter routes).
- Test that real route shapes fit and go through the vault.
- Lean program (`lean/Gate.lean`, built with lean-svm): checks both signatures and records an approval.
- Proof (`lean/GateProof.lean`): a successful approval passed both checks.
- Executor program in Rust: runs exactly the approved instruction, once.
- SDK and LiteSVM tests for both programs together.
- First files: README, design draft, license.
