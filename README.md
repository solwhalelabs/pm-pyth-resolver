# pm-pyth-resolver

[![CI](https://github.com/solwhalelabs/pm-pyth-resolver/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/solwhalelabs/pm-pyth-resolver/actions/workflows/ci.yml)

An open-source Solana program that resolves binary **"price above strike at expiry"** prediction
markets on-chain from a [Pyth](https://pyth.network) `PriceUpdateV2` account, and writes the
outcome **and the evidence it used** into a `Resolution` account that any host program can read.

## Status: M1, localnet only

**Works today (run on a private local validator):**

- The `pyth_resolver` program (Anchor 1.2.2, `pyth-solana-receiver-sdk` 2.0.0) builds to SBF with
  `cargo-build-sbf` and runs on `solana-test-validator`.
- `create_market` and `resolve`, with the six checks below, each rejection with its own error
  code, and the evidence snapshot written on-chain at resolve time.
- Strict boundary rule by default; a bounded-lag policy as an explicit per-market opt-in.
- `pyth-resolve-verify`, a **skeleton** CLI: it re-checks a `Resolution` from its on-chain
  evidence (files or a local RPC).
- 58 tests, all passing at this commit, none of them touching the network:

  | Suite | Tests | What it covers |
  | --- | --- | --- |
  | `resolver-core` (Rust) | 16 | the rules: outcome, boundary edges, lag window, confidence, parameters |
  | `pyth_resolver` (Rust, host) | 4 | the 237-byte `Resolution` layout, discriminator, error codes, receiver ids |
  | verifier (TypeScript) | 9 | account decoders, the rules mirror, verifier PASS/FAIL, CLI exit codes |
  | localnet (TypeScript) | 25 | the program on a private validator: happy paths and every rejection |
  | `inspect-feed` (Python) | 4 | the read-only feed decoder |

  One localnet test resolves against a real `PriceUpdateV2` account captured from devnet
  (`tests/fixtures/pyth-sol-usd-devnet.json`, SOL/USD, posted by the Pyth receiver).

**Does not exist yet:**

- **No devnet or mainnet deployment and no public program ID.** The ID in `declare_id!` is a
  localnet ID only.
- No audit and no users.
- The verifier does not check a resolution against Pyth's price history (`--history` exits with
  code 3), nor that the settlement transaction referenced the price account. Both are M2.
- No verifiable-build hash yet (planned for M2).
- The Pyth Core Compatible receiver is accepted by owner id, but tested only with a preloaded
  account, not with that receiver program running.
- The pm-AMM authority-adapter is not built. A localnet probe showed that pm-AMM accepts a PDA
  of another program as market authority and lets it resolve via CPI (devnet snapshot of
  28 Nov 2026), with constraints; the creator-fee path and the full adapter are untested. See
  [DESIGN.md](DESIGN.md) section 9.
- No Anchor IDL is committed; the tests use a small hand-written client (`tests/client.ts`).

## Why: how it relates to AutoCall

[AutoCall](https://github.com/solwhalelabs/autocall) is our open-source devnet prediction-market
app on the pm-AMM program. Today its keeper reads Pyth **off-chain over RPC** and then calls
pm-AMM's `resolveMarket`, which only the market authority (the keeper key) may call. Settlement
is automated, not trustless: nothing on-chain forces the keeper to report the Pyth price, and
AutoCall's `npm run verify:proof` shows that its `ResolveMarket` transactions do not reference
the Pyth account (`touchesPythFeed: false`). This resolver is the on-chain version of that step.
Its account checks are ported from AutoCall's off-chain `PriceUpdateV2` validation (owner, feed
id, verification level, positive price, exponent range, confidence ratio, future publish time)
and extended with the boundary rule.

## How it works

1. `create_market(market_id, params)` creates a `Resolution` PDA at
   `["resolution", host, market_id (u64 LE)]` with status `Pending`:

   | Field | Meaning |
   | --- | --- |
   | `feed_id` | Pyth price feed id (32 bytes) |
   | `strike`, `strike_expo` | strike = `strike × 10^strike_expo` |
   | `comparison` | `0` = above: YES if price > strike; a tie resolves NO |
   | `expiry_ts` | unix seconds; resolution is allowed at or after this time |
   | `policy`, `max_lag_secs` | `0` = Strict (default), or `1` = BoundedLag with `max_lag_secs > 0` |
   | `max_conf_bps` | maximum `conf / price`, in basis points (1 to 10 000) |

2. After expiry **anyone** may call `resolve` with a `PriceUpdateV2` account. The program checks,
   and rejects with the error in brackets:

   1. owner is a Pyth Solana Receiver program, the Pyth Core receiver
      `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` or the Core Compatible receiver
      `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp` (`WrongOwner`), and the data is a
      `PriceUpdateV2` (`InvalidPriceAccount`)
   2. verification level is `Full` (`PartialVerification`)
   3. feed id equals the market's (`WrongFeedId`)
   4. timing: clock ≥ `expiry_ts` (`TooEarly`), `publish_time` not in the future (`FuturePrice`)
      and not before expiry (`PublishBeforeExpiry`); under **Strict**,
      `prev_publish_time < expiry_ts <= publish_time` (`NotBoundaryUpdate`); under
      **BoundedLag**, `publish_time <= expiry_ts + max_lag_secs` (`PriceAfterWindow`)
   5. price > 0 (`NonPositivePrice`), exponent in [-18, 0] (`BadExponent`),
      `conf × 10 000 ≤ price × max_conf_bps` (`LowConfidence`)
   6. the market is still pending (`AlreadyResolved`)

3. On success the outcome is `YES` (1) or `NO` (2), and the **evidence snapshot** is written into
   the account: price, confidence, exponent, `publish_time`, `prev_publish_time`, `posted_slot`,
   the price account used, whether the strict boundary rule held (`ev_boundary`), the resolve
   slot and time, and the resolver. A rejected attempt changes nothing, so a market can still be
   resolved later with a valid update. A `MarketResolved` event is also emitted.

The rules live in the dependency-free crate [`crates/resolver-core`](crates/resolver-core), which
the program calls directly and which is unit-tested on the host. `cli/src/rules.ts` is its
TypeScript mirror used by the verifier.

### Known limitation: the missed window

A push-feed account holds only its latest update. Under **Strict**, if nobody calls `resolve`
before the next update overwrites the one crossing the expiry, every later `resolve` is rejected
and the market stays pending. **BoundedLag** trades that property for liveness: any `Full`
update inside the window is accepted, so the resolver chooses which one, and `ev_boundary` shows
afterwards whether the strict rule held anyway. Choose it per market and keep the window short.
Details, trust assumptions and sources are in [DESIGN.md](DESIGN.md).

## Reading a `Resolution` from a host program

```rust
use pyth_resolver::Resolution;
let r = Account::<Resolution>::try_from(&resolution_info)?; // checks owner and discriminator
if let Some(yes) = r.resolved_yes() { /* settle your market */ }
```

(Depend on the crate with the `cpi` feature.) The layout is fixed: 237 bytes including the
discriminator, byte offsets in [DESIGN.md](DESIGN.md) section 2.1. Host programs should also check
the PDA seeds and the market parameters they expect.

## Build and test

Requirements: Rust with rustup (1.89 or newer for the host tests), the Solana/Agave CLI 4.4.x
(`cargo-build-sbf`, `solana-test-validator`), Node.js 20 or newer, Python 3. The Anchor CLI is not
needed.

```bash
npm ci
npm run build:program   # target/deploy/pyth_resolver.so
npm test                # Rust + verifier + localnet + inspect-feed tests
```

`npm run test:localnet` starts its own `solana-test-validator` on free local ports in a temporary
directory, preloads the program and the test price accounts, runs the tests, then stops only the
validator process group it started. It never contacts devnet or mainnet. Test keypairs are
generated per run and are not stored in the repository. The `.github/workflows/ci.yml` workflow
runs the same suites.

## Tools

```bash
# pyth-resolve-verify (skeleton): re-check a Resolution from its on-chain evidence
npx tsx cli/pyth-resolve-verify.ts --resolution-file r.json [--price-file p.json]
npx tsx cli/pyth-resolve-verify.ts --rpc http://127.0.0.1:8899 --resolution <ADDRESS>
```

Files use the `solana account <ADDRESS> --output json` format. Exit codes: 0 pass, 1 a check
failed, 2 usage or input error, 3 not implemented yet (`--history`).

```bash
# inspect-feed: read-only decoder for a live PriceUpdateV2 (public devnet RPC by default)
scripts/inspect-feed [ACCOUNT] [EXPIRY_UNIX] [--rpc URL]   # or set SOLANA_RPC_URL
```

## Milestone plan

| Milestone | Target date | Scope |
| --- | --- | --- |
| M1 | 11 Dec 2026 | Program, the six checks and the evidence snapshot, localnet tests, verifier skeleton. This repository today. |
| M2 | 18 Dec 2026 | Devnet deployment and program ID; full `pyth-resolve-verify` including price-history checks; a reference host market; the pm-AMM authority adapter (feasibility already shown on localnet, see DESIGN.md section 9); verifiable-build hash |
| M3 | 23 Dec 2026 | Integration guide with a worked example, recorded demo, v0.1.0 tag |

Dates are plans. Progress is visible in the commit history.

## Credits

Built on the Pyth Network Solana SDKs:
[`pyth-solana-receiver-sdk`](https://crates.io/crates/pyth-solana-receiver-sdk) 2.0.0 (the
`PriceUpdateV2` account type and receiver program ids) and
[`pythnet-sdk`](https://crates.io/crates/pythnet-sdk) 3.0.0, from
[pyth-network/pyth-crosschain](https://github.com/pyth-network/pyth-crosschain), both Apache-2.0.
The boundary rule comes from Pyth's documentation of `PriceFeedMessage.prev_publish_time`. Also
uses [`anchor-lang`](https://crates.io/crates/anchor-lang) 1.2.2 (Apache-2.0) and
[`@solana/web3.js`](https://www.npmjs.com/package/@solana/web3.js) (MIT). This project is not
affiliated with or endorsed by the Pyth Data Association.

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 SolWhale Labs.
