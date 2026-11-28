# pm-pyth-resolver

[![CI](https://github.com/solwhalelabs/pm-pyth-resolver/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/solwhalelabs/pm-pyth-resolver/actions/workflows/ci.yml)

**Status: design stage. The program is not yet implemented. Work started on 28 Nov 2026.**

pm-pyth-resolver is a planned MIT-licensed Solana program that settles binary
**"price above strike at expiry?"** markets from a [Pyth](https://pyth.network) `PriceUpdateV2`
account, with no privileged resolver key, and writes the evidence it used on-chain. A companion
CLI, `pyth-resolve-verify`, is planned so anyone can re-check a settlement from chain state alone.

## What is in this repository today

| Path | What it is |
| --- | --- |
| [`DESIGN.md`](DESIGN.md) | The design: account layout, the six `resolve` checks, the on-chain evidence snapshot, trust assumptions, the missed-window limitation, toolchain, verifier and the pm-AMM adapter path |
| [`scripts/inspect-feed`](scripts/inspect-feed) | A read-only Python script that decodes a live `PriceUpdateV2` account and tests the boundary rule against a given expiry |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | CI that runs the script's offline tests |

There is no program code, no deployment (localnet, devnet or mainnet), no program ID, no audit
and no users yet.

```bash
# Read the devnet SOL/USD price feed account (public devnet RPC by default)
scripts/inspect-feed
# Use your own RPC (the URL is never printed) and test the boundary rule for an expiry
SOLANA_RPC_URL=https://your-rpc.example scripts/inspect-feed 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE 1795890170
# Offline tests
python3 -m unittest discover -s scripts -p 'test_*.py'
```

## Why: how it relates to AutoCall

[AutoCall](https://github.com/solwhalelabs/autocall) is our open-source devnet prediction-market
app on the pm-AMM program. Today its keeper reads Pyth **off-chain over RPC** and then calls
pm-AMM's `resolveMarket`, which only the market authority (the keeper key) may call. Settlement
is automated, not trustless: nothing on-chain forces the keeper to report the Pyth price, and
AutoCall's `npm run verify:proof` shows that its `ResolveMarket` transactions do not reference
the Pyth account (`touchesPythFeed: false`). The push-feed account is overwritten every few
seconds, so a past settlement cannot be re-derived from public chain state.

This resolver is the on-chain version of that step: the program reads the `PriceUpdateV2`
account inside the settlement transaction, applies the checks itself and records what it used.

## Milestone plan

| Milestone | Target date | Scope |
| --- | --- | --- |
| M1 | 11 Dec 2026 | `pyth_resolver` program with the six checks and the evidence snapshot; localnet tests (one per rejection reason, one using a real captured devnet `PriceUpdateV2`) running in CI |
| M2 | 18 Dec 2026 | Devnet deployment and program ID; `pyth-resolve-verify`; a reference host market; the pm-AMM authority-adapter feasibility test on localnet, with its result published either way |
| M3 | 23 Dec 2026 | Integration guide with a worked example, recorded demo, v0.1.0 tag |

Dates are plans. Progress is visible in the commit history.

## Credits

Built for the Pyth Network Solana Receiver and its SDKs (`pyth-solana-receiver-sdk`,
`pythnet-sdk`, from [pyth-network/pyth-crosschain](https://github.com/pyth-network/pyth-crosschain)).
The boundary rule comes from Pyth's documentation of `PriceFeedMessage.prev_publish_time`.
This project is not affiliated with or endorsed by the Pyth Data Association.

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 SolWhale Labs.
