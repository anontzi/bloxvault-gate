# BloxVault Gate

A self-custody gate to Solana DeFi, owned by you. Every action needs two keys that stay on your device, one of them post-quantum (ML-DSA-44).

**Status: experiment. The three programs are deployed on Solana mainnet (31 December 2026), not audited. Test vaults have run orders, a swap and a perps long and short on mainnet. Do not send funds you can not afford to lose.** The EVM vault is deployed on X Layer mainnet, see [`evm/`](evm/README.md).

| Program | Mainnet address |
|---|---|
| Gate (Lean, checks the signature) | `TSzJMe5ayZsTfEDk43USkwuQXseC4NbrneZrkot8krH` |
| Executor (Rust, holds the funds) | `9i9q7tvUqJ1gCASrXMGA9EGdweBS8AQpn6cwHYC2Fb4C` |
| Balance guard (Lean) | `9SMFvPQ4fYW5f2iutEcHsFjXPguyzqPQALKn4JQk4foa` |

All three are still upgradeable by `6rjc3rAL6TwtTkS1daiUwXkXuA1jhHSSVvwnVvaBBym5`, so whoever holds that key can change them. The executor burns BBLX mint `FTm1bfhjFwbecFL5EeFXb5hU6Rj6jnV72szmAMWFpump`. The tests passed (25 of 25) in LiteSVM with these exact gate, executor and guard builds.

**First mainnet order** (31 December 2026): [approve and execute in one transaction](https://solscan.io/tx/5oHQLYVMDHJBv1yZakSry2fwhZUCPCdNZ2fSPwNtJatCNw28z2hd1snWQ1rULfJ9yi9U13UR7bPQcXdDiL2jykpK). ML-DSA-44 verified on chain, 0.001 SOL sent from the vault with a balance floor checked by the guard, 69 BBLX burned (vault balance 100 to 31). About 490,000 compute units, 30,000 lamports in fees.

**Vault for 0.1 SOL** (31 December 2026): a second test vault paid its rent, bought BBLX with 0.02 SOL through Jupiter straight into the vault, kept the rest as SOL, then ran [one order](https://solscan.io/tx/3NdrwuxrRPx9vZ4YYYP6Wm4VHMDt8JEVjNWH4xegzsu7znwgt8JM1yVbYbQ2ZePs9RnQsdRKJYASu5Jxov7QL6Nf) that burned 69 of it. The buy was done by a test script from the funding wallet, not by the vault programs.

**Enforced buy and first swap** (31 December 2026): after the executor upgrade, a third test vault [bought its BBLX while opening](https://solscan.io/tx/2kYGzJkU5HhhnS9HTBaoUBhHbujgxjju4FRrFwWQ2qW11ywxnPBirwhQFGraYwwq5jfR6JszeWTvnV41USwoU8eH), with the program checking the price. It then [swapped 0.005 SOL from the vault to 0.306 USDC](https://solscan.io/tx/5kibLPNJ1JomkyBKtPLkPJBiwxBYsHcpYNm9Gca8KuvexmNxg4ThT9rFgoGv6SAJYUgRd4Q97MP8mWiWXs5cvXBN) through Jupiter with one ML-DSA signed order: signed floors checked, 69 BBLX burned.

**First perps round trip** (31 December 2026): the same vault shorted SOL on Jupiter Perps, size $12 on $10.50 of USDC. It [asked to open](https://solscan.io/tx/cZVgQ9qtvUy5z92zB9CCSf6YtVg9mGLWdJDcuDNXjya21PZ2cpc3v6jqdNnhCHP5wqeLHNgS4BRdDTYarvX4qJu), Jupiter's keeper [filled it](https://solscan.io/tx/PTRjTnRQptGMnSUBvmoc3XrVr9RdJkpsuab7VWsrwZT1MBpnpEGP29vUSu21NXmtDYArJMK2TCbxhzTJU2asrVD) at $61.46, the vault [asked to close](https://solscan.io/tx/avAf8i52FaVSSEfyM3ah3WeS2aVZKypNWHynswFyzZWa88En2uUuR3DRgNL7Py5vccnNPPY9VxQKfw3YsFJwjym) and the keeper [closed it](https://solscan.io/tx/5JFYCsYpjes6yAKgqUMhcg5P6AprhTGa5b3a2e3CZuWQBafzCb6NHZCXwWyNKe6FNDQAMp17KYdmhcbxRsRQfv45), about a minute after the open. About $10.48 came back to the vault. Both requests were ML-DSA signed and burned 69 BBLX each. No program change was needed. Jupiter's keeper and price feed are Jupiter's own, and liquidation needs no signature.

**First long** (31 December 2026): the same vault went long SOL, size $12 on $10.50 of USDC, at $62.40, and closed it. The vault [asked to open](https://solscan.io/tx/5TvbZ9bNHhWE7gRuAkRrG2XMtSX4yC7PQoXK74hCEenQC1E7aydboeepaRRcXkc8foaEKgG9Q53giVDKeTPFPTFV) and [asked to close](https://solscan.io/tx/3epUQMPiTbR94ZbsWsdft5UTACGpdmfAVzZsECmdTt1UiQpb4iyUS55LJFWg4CBQHQ82UA3ySNtymVC4mif7niXF), both ML-DSA signed, and Jupiter's keeper [filled the open](https://solscan.io/tx/5AthJoBZ2YapzYLPu35WSaNb2Swcc4XM6Kr7KHUv4kyxHp2kUuEM4HAWwN9Duo4FhmBUqXaGuSo6kRV159PaCbHK) and [the close](https://solscan.io/tx/2xAsTQQaUk8u24ZdjCMz8nj9Lsy1h1CJxQTMSSHppcZtYBjdHgzRpAXauR8r5Evh5wZRt47z9byvAg7p3g8ouJ7f). The vault's USDC went from 10.78 to 10.74, and it also paid a little SOL and 138 BBLX.

## Use it from the terminal

Node 20 or newer. A new vault takes one top-up of 0.11 SOL: rent, 0.02 SOL of BBLX, 0.02 SOL into the vault, and the rest stays at the setup address for fees.

```sh
npm install
npm run vault new        # or: npm run vault restore (your 24 words)
npm run vault status     # shows where to send SOL
npm run vault create
npm run vault help
```

The SDK orders SOL, ETH and BTC perps (`market`); the terminal `perps` command trades SOL. ETH and BTC are not tried on mainnet yet.

Three separate parts: the Solana vault (`status`, `create`, `send`, `close`, `sweep`), optional DeFi on Solana (`swap`, `perps`, `bridge`, `launch`, `fees`) and an optional second vault on X Layer (`xlayer`, `xlayer create`, `send`, `bridge`, `sweep`; gas in OKB). Every command that moves money shows what it will do and waits for `yes`. Full guide: <https://docs.brainblox.world/vault/terminal>

## BBLX is at the core

- **Every new vault buys BBLX.** A vault runs no order until it is opened, and opening it swaps 0.02 SOL into BBLX through Jupiter, delivered to the vault.
- **5% slippage, enforced by the program.** The vault must receive at least 95% of what 0.02 SOL buys at the reserves of the [BBLX pool](https://solscan.io/account/Ek2LqUWXzBt3rLu7W8qZo5GBq8Piz2KKPv8qhrLesTKX), or the opening fails.
- **Every transaction burns 69 BBLX** from the vault.

Both rules are in the executor program; neither is proven in Lean. The executor on mainnet was upgraded to this version on 31 December 2026; vaults opened before that stay open.

The price check reads the Pump AMM pool account. If that layout changes, new vaults cannot be opened until the executor is upgraded; vaults already open are not affected.

## Roadmap

This is what has run on mainnet with test vaults and what has not. The [terminal tool](#use-it-from-the-terminal) runs the vault and its DeFi commands.

**First**
1. Mainnet deploy (done: programs deployed, test orders run)
2. Swaps (first one run on mainnet with a test vault)
3. Perps (a short and a long opened and closed on Jupiter Perps on mainnet; Percolator tested locally, own market later)
4. Bridge from X Layer into the vault, starting with USDC

**Later**
- LP farming
- Lending
- Privacy

## Checkpoint mode (on mainnet, not audited)

Opt-in per vault, off by default. When it is on, an approved order that moves funds out (a send, a bridge, or anything the program does not recognise) also waits until Blueshift's [Afterglow](https://github.com/blueshift-gg/afterglow) has finalized a post-quantum checkpoint newer than the moment the order was queued, or until 24 hours have passed. Two kinds of order do not wait: a Jupiter swap that must leave the vault with more of what it buys, and a Jupiter Perps request made and paid by the vault. Turning the mode off waits like a send. A new order replaces the one that is waiting.

Afterglow is experimental, unaudited and upgradeable, and on 1 January 2027 it had not finalized a checkpoint on mainnet. Until it does, every waiting order takes the full 24 hours. It only adds a wait: every order still needs the ML-DSA-44 approval. It does not protect a stolen key, and the swap rule trusts the minimum the signer chose. The executor on Solana mainnet was upgraded with this code on 1 January 2027. A test vault then ran [one send](https://solscan.io/tx/2ZXu4Aefx3KHGjVyK9gZxuRmzGSqYuYgM78WcK4e1wzeEsemrcavzJB5Jc1BPiD2KM4HrjASZko9e58apUZjWPGX), which shows in the history of Afterglow's [`Latest`](https://solscan.io/account/4CMuo1Av846ucgabiWVtL7Kyub6SGjhfXNz1RoZyfXMk) account because every order now reads it. Checkpoint mode itself has only been tested in LiteSVM with a made-up checkpoint account. It has not been turned on on mainnet, and it is not proven or audited. Clients need the new SDK: `execute` takes two more accounts.

## Vector approvals (ML-DSA-44 through Blueshift's Vector)

A vault can have its approvals checked by Blueshift's [Vector](https://github.com/blueshift-gg/vector) program and its [ML-DSA-44 verifier](https://github.com/blueshift-gg/vector-mldsa44) instead of the Lean program. Same 24 words, same vault address, same funds.

- A new vault opens in about 3 transactions instead of about 24. An existing vault moves over with one order (`engine.upgrade`); it can not move back.
- Each approval still needs both keys: the vault key signs the transaction, and a Vector `Advance` signed with ML-DSA-44 must be in it.
- **The Lean proofs do not cover this path.** It trusts Vector and its verifier, which Blueshift can still upgrade and whose audit is not complete.
- The relayer has to run this version before orders of such vaults can be run from the yard.

Tested in LiteSVM (`tests/vector.test.mjs`, and the bridge in `tests/bridge.test.mjs`) with both Blueshift programs built from their deployed commits. Also run end to end on Solana mainnet against a separate test copy of the executor (`HmtArJy4i9LerodD1bKRbWRX2YhWzvTXBGat4mPUPgzf`), on 2 January 2027: open an old vault, [move it to Vector](https://solscan.io/tx/3XxnEbWJBeZZGU82VLVs2yyr9Ljz84XUCnuuzhYoW663GP62rmaxCjZwUWnCRhArDECK2hDv9MPWwDtgShvAJE2i), send, swap, USDC bridge, a Jupiter Perps long, close, then a new Vector vault with send, swap and close. The main executor above has had it since 2 January 2027; on it, a new Vector vault sent SOL through the yard, run by the live relayer. Not run on mainnet: launch and checkpoint mode.

## Burn

Every executed order burns 69 BBLX from the vault, enforced by the executor program. A vault holding less can not run an order until more is sent to it. The mint is set when the program is built (`GATE_BURN_MINT`). Closing does not burn.

## Closing

`close` needs both signatures and returns the rent of the vault state to the vault key. It does not check what the authority still holds, so move every asset out first, and never reuse the state key.

## Three programs

| Program | Written in | What it does |
|---|---|---|
| `lean/Gate.lean` | Lean, built with [lean-svm](https://github.com/aeyakovenko/lean-svm) | Checks the vault key and the ML-DSA-44 signature and records an approval |
| `program/` | Rust (Pinocchio) | Holds the funds and runs exactly the approved instruction, once. It can call another program |
| `lean/Guard.lean` | Lean, built with lean-svm | Checks a signed balance floor after the instruction. Read-only |

## Floors

An order can carry up to 4 floors: a token account of the vault, or the vault's SOL, must still hold at least a given amount after the instruction. The floors are part of the signed message, so the relayer can't remove or lower them. The executor calls the guard once per floor, and if a floor is not met the whole transaction fails. For a token account the guard also requires that the vault still owns it and that no delegate or close authority was added.

Accounts without a floor are not checked. What the instruction does with them is limited only by the instruction you signed.

## What is proven

These proofs cover approvals made by the Lean program, not the [Vector path](#vector-approvals-ml-dsa-44-through-blueshifts-vector).

`lean/GateProof.lean` proves, about the Lean program: an approval that succeeds passed both checks, the vault key signing the transaction and ML-DSA-44 verification.

`lean/GuardProof.lean` proves, about the guard: if it succeeds, the token account is a live account of the vault with no delegate or close authority and holds at least the floor (`floor_holds`), or the SOL balance is at least the floor (`sol_floor_holds`).

What is not proven: the Rust program (including that it calls the guard), what goes into the signed message, that the other Lean instructions never mark an approval, and the compiled bytes (lean-svm certifies its translation, but its read-bounds check reports not certified).

## Tested locally

In LiteSVM, with all three programs:

| | Compute units | Transaction size |
|---|---|---|
| Approve | about 458,000 | 2,780 bytes |
| Execute a token transfer | about 8,000 | 429 bytes |
| Approve and send SOL in one transaction | about 464,000 | 2,968 bytes |
| Execute a USDC to SOL route shape (26 accounts) | about 12,000 without the swap | 890 bytes |
| Execute a SOL to BONK route shape (28 accounts) | about 13,000 without the swap | 990 bytes |

The limit is 4,096 bytes. Refused: a wrong or missing key, a changed action, fee or expiry, a replay, a second run, an expired approval, and an approved instruction that tries to use the relayer's signature.

The two route shapes are Jupiter's answers with `maxAccounts=20`, run against a program that accepts anything, so they show a route fits, not that the swap works. The vault lists at most 48 accounts, and routes asked with `maxAccounts=40` were larger than that, so a client has to ask for small routes.

### Percolator perps

The vault traded on [Percolator](https://github.com/aeyakovenko/percolator-lean)'s own program, unchanged: open an account, deposit USDC, go long 0.1 coin, close and withdraw, each as an approved instruction with the vault as the trader. Deposit and withdraw carried floors. The test creates its own market, price feed and counterparty, so a live market has not been tried. It is skipped unless `tests/percolator/percolator.so` is there. It passed (5 of 5) on a build of commit `a6c7e9d`, and again on 31 December 2026 on the round 17 core program dumped from mainnet ([`5wKJyhyfQg7gWXkk6s8pMCCLBAFwzXJgsDNozaDDsGcp`](https://solscan.io/account/5wKJyhyfQg7gWXkk6s8pMCCLBAFwzXJgsDNozaDDsGcp), 265912 bytes, sha256 `02ac408ab31285572d2da7a64c628ac7b5432a99470f1c15376c1e3853fc26bf`, the hash percolator-lean `54c7ebe` pins for its certified build). To run it on that program:

```sh
solana program dump 5wKJyhyfQg7gWXkk6s8pMCCLBAFwzXJgsDNozaDDsGcp tests/percolator/percolator.so -u mainnet-beta
node --test tests/percolator.test.mjs
```

Both runs are local, in LiteSVM.

### Jupiter swaps on a copy of mainnet

On 31 December 2026 both programs ran in LiteSVM next to Jupiter and the markets copied from mainnet, with the vault's token balance written into the copy. No real funds and no live transaction.

| Swap | Hops | Token programs |
|---|---|---|
| USDC to SOL (wrapped), Raydium CLMM and Whirlpool | 1 | Token |
| USDC to JUP, USDC to BONK, JUP to USDC, BONK to SOL | 1 | Token |
| SOL (wrapped) to BONK | 1 | Token |
| SOL (wrapped) to USDC | 2 | Token |
| BONK to JUP, JUP to BONK | 2 | Token |
| USDC to PYUSD, PYUSD to SOL (wrapped) | 1 | Token and Token-2022 |

Every swap delivered at least the signed minimum. Token-2022 mints with transfer fees or transfer hooks are not tested.

Routes through BisonFi and ZeroFi failed in the copy, and failed the same way from an ordinary wallet without the vault, so those markets are not tested.

Native SOL: the executor wraps it before the swap and unwraps it after, in the same transaction and as part of the signed action. SOL to USDC, USDC to SOL and SOL to BONK ran this way on a mainnet copy, and the unit tests cover a changed wrap amount, a skipped unwrap and a wrong wrapped-SOL account.

Not tested yet: Helius Privacy Rings (see [DESIGN.md](DESIGN.md)), a liquidation on Jupiter Perps, a request the keeper turns down, or Percolator on a live network. On mainnet one swap pair (SOL to USDC) has run; the other pairs above ran on the copy only.

## Billboards

Twenty billboard slots in BrainBlox World, paid in $BBLX from a vault with one approval (`billboard/`, `sdk/billboard.mjs`). The program is on Solana mainnet at [`DzJ4X7mrMsDsH9ZuqZnQSmxjsabcEqCQjjJGj2Mxd39v`](https://solscan.io/account/DzJ4X7mrMsDsH9ZuqZnQSmxjsabcEqCQjjJGj2Mxd39v), a [verified build](https://verify.osec.io/status/DzJ4X7mrMsDsH9ZuqZnQSmxjsabcEqCQjjJGj2Mxd39v) of commit `deeb926`, upgradeable and not audited. The board is open with 20 empty slots and all 20 certificates are made, in the collection [`3nqtTTfJCYo4uwVsYgqustXath7QBgTUAJB1RMsjmSk3`](https://solscan.io/account/3nqtTTfJCYo4uwVsYgqustXath7QBgTUAJB1RMsjmSk3). The web app has no billboard screen yet.

- Slot 1 is the videotron at the start point, slots 2 to 5 are videotrons, slots 6 to 20 are picture banners.
- An empty slot costs 100,000 (slot 1), 50,000 (videotrons) or 25,000 BBLX (banners), all burned.
- A rented slot can be taken over for 1.25x the price last paid (`p`). The previous owner gets 1.12 `p` at once, everyone who owned the slot before them shares 0.05 `p` equally, and the rest is burned. With no former owner yet, that 0.05 `p` is burned too. Former owners claim their share themselves.
- Any slot can take a picture or an MP4 (up to 10 seconds and 3 MB). A slot taken with a video also pays 0.1 SOL to the platform vault. The address is built into the program.
- Each slot has one certificate, a Metaplex Core asset in the collection "BrainBlox Billboards", held by whoever has the slot. A takeover moves it. It is frozen: its owner cannot transfer or sell it. Certificates can be made before the first rent (`certifyInstruction`); the board holds them and hands each to its first owner. Their starting pictures are in `relayer/nft/`.
- The payment writes a hash of the banner, video, title, description and X username into the slot, and the relayer shows only the upload with that hash (`relayer/billboard-files.mjs`). The same server gives each certificate its metadata and picture, with the banner on it (`relayer/billboard-nft.mjs`).
- Relayer settings: `BILLBOARD_DIR`, `BILLBOARD_BASE` (public address of the relayer) and `BILLBOARD_PROGRAM`. A hash written in `BILLBOARD_DIR/hidden.txt` is not shown.

Build for a deploy with `npm run build:billboard`; the video fee goes to the platform's BloxVault `HUV9A9SNTegBpe9oz2z618CHQu9AT8S27wXCLLAFRVaL`, set in `billboard/src/lib.rs`. For the tests: `npm run build:billboard:test`, plus a Metaplex Core build at `tests/core/mpl_core_program.so` (`cargo build-sbf --arch v3` in `programs/mpl-core` of metaplex-foundation/mpl-core).

## Relayer

`relayer/relayer.mjs` pays Solana's fee for an order and is paid the fee signed in it, so a vault needs no SOL outside itself to run one. It signs only as fee payer: an approval and its execution (or the execution alone, when the owner approved earlier), plus token accounts to create. Its address may appear nowhere else in the transaction, and the order's fee must cover the cost. `sdk/client.mjs` builds these transactions. Tested in LiteSVM (`tests/relayer.test.mjs`), not yet run against a live network.

```sh
RPC_URL=<rpc> LEAN_ID=<gate> EXECUTOR_ID=<executor> SCRATCH=<account> RELAYER_KEY=relayer.json node relayer/relayer.mjs
```

## Open relay yard

Every order has two ways to run, and the owner picks per order.

- **Run it myself:** the setup address approves and executes, usually in one transaction. No service fee. The order's fee only pays back the rent of a new token account.
- **Post to the yard:** the owner approves on chain (good for about 10 minutes) and posts the order as a memo on Solana Edgenet. Anyone can carry it out and is paid the fee signed in it (0.001 SOL plus account rent). The post holds no key and no signature: the executor runs only the instruction the approval names, so a changed post does nothing. If nobody takes it, the owner can run it, or it expires.

The relayer also watches the yard (`relayer/watch.mjs`). To run your own, start the relayer with your RPC and key, plus `GUARD_ID`, `BURN_MINT`, and `WAIT=0` to take orders at once. Programs are unchanged for this. Tested in LiteSVM with a stand-in yard, not yet on Edgenet or a live network.

`sdk/launch.mjs` creates a Pump.fun coin from a vault with one order. Its creator is an address of a small fee program that always splits creator fees 80% to the vault and 20% to the platform. The relayer can keep the coin's logo and file and list launched coins (`relayer/launch-files.mjs`); a coin is listed only after it is found on chain. The fee program (`launch-fees/`) is on Solana mainnet at [`CXFbtTkYgk9SHP5AL3jVm3BjacNtdCf2JGmKqndnsmVJ`](https://solscan.io/account/CXFbtTkYgk9SHP5AL3jVm3BjacNtdCf2JGmKqndnsmVJ), a [verified build](https://verify.osec.io/status/CXFbtTkYgk9SHP5AL3jVm3BjacNtdCf2JGmKqndnsmVJ) of commit `deeb926`, upgradeable and not audited. The flow is tested in LiteSVM against the mainnet Pump programs; no coin has been launched with it on mainnet yet.

## Bridge

A perps long paid with USDC from an X Layer vault, on mainnet (31 December 2026), run from the terminal: 15 USDC [left the Solana vault](https://solscan.io/tx/57dbRJkFwMo36KnDWdPjwX4h3N1risK4cECPH915YyeT2yTTrYGHcrszkDuybrsV6DZt75xPrKfsEp3CbSax8uBK), [arrived on X Layer](https://www.oklink.com/xlayer/tx/0xb7e2d978973c035901631dc2ae7640301b66ab72eb4911d296122217e530945f), was [bridged back](https://www.oklink.com/xlayer/tx/0x62e8cf84fc772f336e0db1130d715abced62d492446cb12f80e504a227b90b99) and [arrived on Solana](https://solscan.io/tx/5YoCMf1DZek4MJStDsFLfTqNAw3jrgUXpn7WDfT7TcprqmFNKdgkkk9ccRBz9fx66UEEjkxUERWyJtYaUKTP8fgV) as 14.839449. The vault then [asked to open](https://solscan.io/tx/19ykecr94hDRazCevBX3qF9YLUgLyB7J5goPVyKNmeP339j3RLVrjUaMuiJ8PArvmc25mJqiad8bhUoVFi1JTCS) a $12 long on $10.50, Jupiter [filled it](https://solscan.io/tx/3KufK1BSvNNXSnFva9UnxynQWkgeys2nNfXQkiWnevqW37QUMWSFVVMVRp8WgCV7qd79hd5VrgYtH8UwjaFNdges), the vault [asked to close](https://solscan.io/tx/23ccXaogveKdfYPa2cf2b4jvWL3CCPRrSGgEAFU1rTGkTuas3RJ3DQ7fKJHXNB6WbCisP1JrwwULwXo9ip2xpfA1) and Jupiter [closed it](https://solscan.io/tx/5E6HXir5KtiuqTcZvnNxLDDTGQDq6P9uZcmNWR5QDCCQvpbmAUFCY4pkxtVG4sDjCeXmMHGCiLkYoYHYmjEqdueK).

First USDC bridge round trip on mainnet (31 December 2026): 1 USDC left the Solana vault ([burn](https://solscan.io/tx/2Hpc1HDb5m8UBxJhStTJ2TQA3NFmyNC3Abr5TLhkrpqhhmEoSuGooNa8kEJuAQyCgYAd95ZRS9hfYrCpog72To6)), 0.949389 [arrived](https://www.oklink.com/xlayer/tx/0xfa1cfed922f6e6cbbb06860851a149164c55bca312992f36857f6f48aeee9fba) in an X Layer vault, and [sent back](https://www.oklink.com/xlayer/tx/0x92fb03327ff8bec88b819969387d459a243fb03597369e1997dd53c18685ed5d), 0.852603 [arrived](https://solscan.io/tx/5Ei7bLDBVSw3btqXSVqGEwjxRJ2wtobGTh8PE19KcBB8vLRfDkqphg1KYhkdPxWucnk5fgUBMhEmF4VCCdY7yMAo) in the Solana vault. The difference is Circle's fees.

**Solana to X Layer** (`sdk/cctp.mjs`): the vault burns USDC through Circle CCTP V2 in one approved order, and Circle's Forwarding Service mints it to your EVM address. It runs yourself or from the yard, and the programs need no change. The vault pays about 0.0015 to 0.004 SOL rent for Circle's message account, which Circle lets the payer take back after 5 days (not built yet), plus 69 BBLX like any order. Tested in LiteSVM against Circle's CCTP programs built from source, and run on mainnet once, self-run (the yard path has not moved USDC on mainnet).

**X Layer to Solana**: see [`evm/`](evm/README.md).

## Vault engine

`sdk/vault3.mjs` is what an app drives: both keys from the same 24 words, opening a vault (with its BBLX buy), sending SOL and tokens, swapping and closing, run by the owner or through the yard (`sdk/yard.mjs`). Opening costs the vault key about 0.075 SOL in the local test, most of it rent and the 0.02 SOL BBLX buy. A swap stays in the vault, and SOL left on the setup address can be taken back (`sweep`). `sdk/rpc.mjs` reads the chain over JSON-RPC. `node tools/build-web.mjs` bundles the engine for the browser into `web/bloxvault3.js` and the EVM client (`evm/browser.mjs`) into `web/bloxvault-evm.js`, both vendored by the Brainblox app. `sdk/perps.mjs` builds Jupiter Perps requests (long or short SOL, 1.1x to 5x, at least 10 USDC) and the engine sends them as ordinary orders; Jupiter's keeper fills or refuses each one in a later transaction. Long and short are tested on a local copy of mainnet with a stand-in keeper, and both have run on mainnet with Jupiter's keeper. Opening, sending, swapping, sweeping and closing are tested in LiteSVM with a stand-in for Jupiter (`tests/vault3.test.mjs`).

Swaps ask Jupiter for 1% slippage. `swapWithRetry` tries a swap that slipped once more at a new price, whose minimum can be at most 1% under the first. If that fails too, an app can ask `price` for a wider limit, up to 5%. The terminal tool uses 1% and does not retry.

## Build and test

Needs Node 20+, the Solana build tools and Lean (`elan`).

```sh
npm install
npm run build:lean      # builds lean/build/gate.so and guard.so and checks the proofs
npm run build:program   # builds the executor for the test addresses of the Lean programs
npm run build:noop      # the stand-in program for the route test
npm run build:standin   # the stand-in for Jupiter in the opening buy
npm test
```

For Solana mainnet, build with `--features mainnet`, which has the addresses built in. The executor on mainnet is a [verified build](https://verify.osec.io/status/9i9q7tvUqJ1gCASrXMGA9EGdweBS8AQpn6cwHYC2Fb4C) of commit `1943bce` (the two Lean programs are not covered):

```
solana-verify verify-from-repo -um --program-id 9i9q7tvUqJ1gCASrXMGA9EGdweBS8AQpn6cwHYC2Fb4C https://github.com/anontzi/bloxvault-gate --commit-hash 1943bce0814001594aa592534d0447b6b26f3c76 --library-name bloxvault_gate --mount-path program --base-image solanafoundation/solana-verifiable-build:4.4.2 --arch v3 -- --features mainnet
```

A verified build means the program matches the source. It is not an audit. For any other deploy, build the executor with `GATE_LEAN_ID` and `GATE_GUARD_ID` set to the addresses of the two Lean programs, `GATE_BURN_MINT` to BBLX and `GATE_BURN_POOL` to its pool. Whoever can upgrade any of the three programs can take the funds or switch off a check, so a program nobody can change needs all three upgrade authorities revoked.

## ML-DSA multisig

[`multisig/`](multisig/) is a separate experiment: a 2-of-3 SOL multisig whose members are ML-DSA-44 keys, written in Lean. Local tests only, not deployed, not audited.

## Upstream fixes

[`upstream/lsj-replay-key/`](upstream/lsj-replay-key/): a patch and test for `lean-svm-jit`, so its replay check follows the message hash and not the signature.

## Related

- [bloxvault-bounty](https://github.com/anontzi/bloxvault-bounty): BloxVault v2, live on mainnet with an open 10 SOL bounty

## License

Apache-2.0
