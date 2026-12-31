# BloxVault Gate

A self-custody gate to Solana DeFi, owned by you. Every action needs two keys that stay on your device, one of them post-quantum (ML-DSA-44).

**Status: experiment. The three programs are deployed on Solana mainnet (31 December 2026), not audited. Test vaults have run orders, a swap and one perps round trip on mainnet. Do not send funds you can not afford to lose.**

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

## BBLX is at the core

- **Every new vault buys BBLX.** A vault runs no order until it is opened, and opening it swaps 0.02 SOL into BBLX through Jupiter, delivered to the vault.
- **5% slippage, enforced by the program.** The vault must receive at least 95% of what 0.02 SOL buys at the reserves of the [BBLX pool](https://solscan.io/account/Ek2LqUWXzBt3rLu7W8qZo5GBq8Piz2KKPv8qhrLesTKX), or the opening fails.
- **Every transaction burns 69 BBLX** from the vault.

Both rules are in the executor program; neither is proven in Lean. The executor on mainnet was upgraded to this version on 31 December 2026; vaults opened before that stay open.

The price check reads the Pump AMM pool account. If that layout changes, new vaults cannot be opened until the executor is upgraded; vaults already open are not affected.

## Roadmap

This is what has run on mainnet with test vaults and what has not. There is no app for any of it yet.

**First**
1. Mainnet deploy (done: programs deployed, test orders run)
2. Swaps (first one run on mainnet with a test vault)
3. Perps (one short opened and closed on Jupiter Perps on mainnet; Percolator tested locally, own market later)
4. Bridge from X Layer into the vault, starting with USDC

**Later**
- LP farming
- Lending
- Privacy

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

The vault traded on [Percolator](https://github.com/aeyakovenko/percolator-lean)'s own program, unchanged: open an account, deposit USDC, go long 0.1 coin, close and withdraw, each as an approved instruction with the vault as the trader. Deposit and withdraw carried floors. The test creates its own market, price feed and counterparty, so a live market has not been tried. It is skipped unless `tests/percolator/percolator.so` is there (built from commit `a6c7e9d`).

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

Not tested yet: Helius Privacy Rings (see [DESIGN.md](DESIGN.md)), a long or a liquidation on Jupiter Perps, a request the keeper turns down, or Percolator on a live network. On mainnet one swap pair (SOL to USDC) has run; the other pairs above ran on the copy only.

## Relayer

`relayer/relayer.mjs` pays Solana's fee for an order and is paid the fee signed in it, so a vault needs no SOL outside itself to run one. It signs only as fee payer: an approval and its execution (or the execution alone, when the owner approved earlier), plus token accounts to create. Its address may appear nowhere else in the transaction, and the order's fee must cover the cost. `sdk/client.mjs` builds these transactions. Tested in LiteSVM (`tests/relayer.test.mjs`), not yet run against a live network.

```sh
RPC_URL=<rpc> LEAN_ID=<gate> EXECUTOR_ID=<executor> SCRATCH=<account> RELAYER_KEY=relayer.json node relayer/relayer.mjs
```

## Vault engine

`sdk/vault3.mjs` is what an app drives: both keys from the same 24 words, opening a vault (with its BBLX buy), sending SOL and tokens, swapping and closing. Opening costs the vault key about 0.075 SOL in the local test, most of it rent and the 0.02 SOL BBLX buy. A swap stays in the vault, and SOL left on the setup address can be taken back (`sweep`). `sdk/rpc.mjs` reads the chain over JSON-RPC. `node tools/build-web.mjs` bundles the engine for the browser into `web/bloxvault3.js`, which the Brainblox app vendors. Opening, sending, swapping, sweeping and closing are tested in LiteSVM with a stand-in for Jupiter (`tests/vault3.test.mjs`).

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

For a real deploy, build the executor with `GATE_LEAN_ID` and `GATE_GUARD_ID` set to the addresses of the two Lean programs, `GATE_BURN_MINT` to BBLX and `GATE_BURN_POOL` to its pool. Whoever can upgrade any of the three programs can take the funds or switch off a check, so a program nobody can change needs all three upgrade authorities revoked.

## ML-DSA multisig

[`multisig/`](multisig/) is a separate experiment: a 2-of-3 SOL multisig whose members are ML-DSA-44 keys, written in Lean. Local tests only, not deployed, not audited.

## Upstream fixes

[`upstream/lsj-replay-key/`](upstream/lsj-replay-key/): a patch and test for `lean-svm-jit`, so its replay check follows the message hash and not the signature.

## Related

- [bloxvault-bounty](https://github.com/anontzi/bloxvault-bounty): BloxVault v2, live on mainnet with an open 10 SOL bounty

## License

Apache-2.0
