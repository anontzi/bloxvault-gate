# BloxVault Gate

A self-custody gate to Solana DeFi, owned by you. Every action needs two keys that stay on your device, one of them post-quantum (ML-DSA-44).

**Status: design stage.** There is no program here yet. Nothing is deployed, tested or audited. Do not send funds anywhere for this.

## What it is meant to do

- Hold SOL, SPL tokens (including Token-2022) and NFTs
- Run any action you sign: transfers first, then swaps, perps, lending, staking and LP
- Fund and send privately through [Privacy Cash](https://github.com/Privacy-Cash/privacy-cash)
- Never need your main wallet

## How it works

1. Make a vault from two new keys: a vault key (Ed25519) and an ML-DSA-44 key.
2. Fund it.
3. Pick an action and sign it with both keys on your device.
4. A relayer sends it. The vault checks both signatures and runs exactly what you signed, once.

The full design and the open questions are in [DESIGN.md](DESIGN.md).

## Related

- [bloxvault-bounty](https://github.com/anontzi/bloxvault-bounty): BloxVault v2, live on mainnet with an open 10 SOL bounty

## License

Apache-2.0
