# Developer Tooling Grant Proposal

Solana Foundation

## 1. Applicant Information

**Project / Tool Name**

pm-pyth-resolver

**Applicant / Organization**

SolWhale Labs (individual applicant, Cyprus)

**Primary Contact (name, email, Telegram/X)**

SolWhale Labs, support@solwhalelabs.com, X [@solwhalelabs](https://x.com/solwhalelabs)

**Total Amount Requested (USD)**

$5,400

**Relevant Experience & Track Record**

We are SolWhale Labs, an individual applicant in Cyprus. Development is done with AI coding agents that the applicant (SolWhale Labs) operates and reviews; all code, tests and commits are public.

Our relevant shipped work is [AutoCall](https://github.com/solwhalelabs/autocall), an open-source devnet app that settles short-dated price markets through an off-chain keeper. AutoCall's own tests show that its settlement transactions do not reference the Pyth price account at all: nothing on-chain forces the keeper to report the Pyth price. We are the right team to build the on-chain version of that step because we measured the gap in our own public code, documented it honestly, and then built a reusable resolver to close it.

We are a new team. The public repositories under [github.com/solwhalelabs](https://github.com/solwhalelabs) were created on 28 November 2026. This project has no users yet, no audit and no mainnet program, and we have not received any grant so far. AutoCall is a working prototype, with 64 offline unit tests passing and a read-only devnet proof, not a product with users. We do not claim adoption. Open-source Pyth-settled binary markets already exist inside single market programs; ours differs as a standalone, host-agnostic resolver with evidence written on-chain at settlement and an independent verifier.

Work started on 28 November 2026 at our own cost. Component C1 below, the resolver program and tests on localnet, was completed before a grant decision. We ask whether the Foundation funds work delivered before a decision.

Licence: MIT; willing to dual-license MIT/Apache 2.0 if the Foundation requires it.

## 2. Overview of Ecosystem Impact

**How is this project a public good for the Solana community?**

The problem is settlement of binary "price above strike at expiry?" markets by a single off-chain key. On 15 November 2026 Pyth deprecated the sponsored Solana push updates for a list of feeds that includes Crypto.BTC/USD and Crypto.ETH/USD, and on 18 November 2026 confirmed they have now been paused. Applications that need those prices must post and verify a `PriceUpdateV2` themselves (pull). A push-feed account also holds only the latest update and is overwritten, so a past settlement cannot be re-derived from public chain state unless the program records its inputs. The devnet SOL/USD feed still updates.

[pm-pyth-resolver](https://github.com/solwhalelabs/pm-pyth-resolver) is an open-source Solana program (Anchor crate `pyth_resolver`) that settles those markets from a `PriceUpdateV2` account, with no privileged resolver key, and writes the evidence it used on-chain, plus a CLI, `pyth-resolve-verify`. Any host program can read the `Resolution` account and settle itself. The repository is public under the MIT licence (willing to dual-license MIT/Apache 2.0 if the Foundation requires it). A market program, a keeper, or a third-party verifier can use the tool without us.

**Specific benefits to Solana developers**

- A host program can depend on the crate with the `cpi` feature, read a `Resolution` account (fixed 237-byte layout, with owner and discriminator checks), and settle once the market is resolved. Hosts should also check the PDA seeds and the market parameters they expect.
- After expiry, anyone may call `resolve`. There is no privileged resolver key.
- The default strict boundary rule (`prev_publish_time < expiry <= publish_time`) and a bounded-lag per-market opt-in live in a dependency-free `resolver-core` crate, with a TypeScript mirror used by the verifier.
- After C2, `pyth-resolve-verify` will check a resolution against Pyth price history and confirm that the settlement transaction referenced the price account, so a developer or user can verify a settlement independently. Today the verifier is a skeleton that re-checks a `Resolution` from its on-chain evidence only.
- An optional pm-AMM authority adapter, or a public write-up if the adapter cannot work against the live program, gives existing pm-AMM markets a path to on-chain Pyth settlement, subject to the constraints in section 3.

## 3. Product Design

**Architecture & how it works**

`create_market(market_id, params)` creates a `Resolution` PDA at seeds `["resolution", host, market_id (u64 LE)]` with status `Pending`. Parameters are the Pyth feed id, strike and strike exponent, comparison (0 = above: YES if price > strike; a tie resolves NO), expiry timestamp, policy (0 = Strict, the default, or 1 = BoundedLag with `max_lag_secs > 0`), and `max_conf_bps`.

After expiry, anyone may call `resolve` with a `PriceUpdateV2` account. The program checks, and rejects with a named error:

1. Owner is a Pyth Solana Receiver program — the Pyth Core receiver `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` or the Core Compatible receiver `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp` (`WrongOwner`) — and the data is a `PriceUpdateV2` (`InvalidPriceAccount`).
2. Verification level is `Full` (`PartialVerification`).
3. Feed id equals the market's (`WrongFeedId`).
4. Timing: clock ≥ `expiry_ts` (`TooEarly`); `publish_time` is not in the future (`FuturePrice`) and not before expiry (`PublishBeforeExpiry`); under Strict, `prev_publish_time < expiry_ts <= publish_time` (`NotBoundaryUpdate`); under BoundedLag, `publish_time <= expiry_ts + max_lag_secs` (`PriceAfterWindow`).
5. Price > 0 (`NonPositivePrice`), exponent in [-18, 0] (`BadExponent`), and `conf × 10 000 ≤ price × max_conf_bps` (`LowConfidence`).
6. The market is still pending (`AlreadyResolved`).

On success the outcome is YES (1) or NO (2), and an evidence snapshot is written into the account: price, confidence, exponent, `publish_time`, `prev_publish_time`, `posted_slot`, the price account used, whether the strict boundary rule held (`ev_boundary`), the resolve slot and time, and the resolver. A rejected attempt changes nothing, so a market can still be resolved later with a valid update. A `MarketResolved` event is also emitted.

The rules live in [`crates/resolver-core`](https://github.com/solwhalelabs/pm-pyth-resolver/tree/e94e62c/crates/resolver-core), which the program calls directly. Layout, trust assumptions and sources are in [DESIGN.md](https://github.com/solwhalelabs/pm-pyth-resolver/blob/e94e62c/DESIGN.md).

Known limitation (the missed window): a push-feed account holds only its latest update. Under Strict, if nobody calls `resolve` before the next update overwrites the one crossing the expiry, every later `resolve` is rejected and the market stays pending. BoundedLag trades that property for liveness: any `Full` update inside the window is accepted, so the resolver chooses which one, and `ev_boundary` shows afterwards whether the strict rule held anyway.

**Key features**

- On-chain `create_market` and `resolve`, with the six checks above and a named error for each rejection.
- An on-chain evidence snapshot at resolve time, so a settlement can be re-checked from public chain state.
- Strict boundary rule by default; bounded lag as an explicit per-market opt-in.
- No privileged resolver key.
- `pyth-resolve-verify`, today a skeleton CLI that re-checks a `Resolution` from its on-chain evidence (files or a local RPC). Price-history and settlement-transaction checks are C2.
- `inspect-feed`, a read-only decoder for a live `PriceUpdateV2`.
- 58 tests, all passing at commit [`e94e62c`](https://github.com/solwhalelabs/pm-pyth-resolver/commit/e94e62c8dab6e928b6691dc1477c7e97b9146fa6) (16 core, 4 program host, 9 verifier, 25 localnet and 4 inspect-feed).

What does not exist yet: no devnet or mainnet deployment and no public program ID (the id in `declare_id!` is a localnet id only); no users; no audit; the verifier does not yet check a resolution against Pyth price history or confirm that the settlement transaction referenced the price account; no `solana-verify` build hash; the Pyth Core Compatible receiver is accepted by owner id but tested only with a preloaded account, not with that receiver program running; the pm-AMM adapter is not built and is not in the repository; no committed Anchor IDL (tests use a small hand-written client); the reference host, integration guide, recorded demo and v0.1.0 tag are not done.

**Integration into existing developer workflows**

A host program reads the `Resolution` account and settles itself once the status is resolved:

```rust
use pyth_resolver::Resolution;
let r = Account::<Resolution>::try_from(&resolution_info)?; // checks owner and discriminator
if let Some(yes) = r.resolved_yes() { /* settle your market */ }
```

Depend on the crate with the `cpi` feature. A minimal reference host is part of C2.

For existing pm-AMM markets, an authority-adapter path was probed on localnet only, against a 28 November 2026 snapshot of the devnet pm-AMM program: a PDA of a separate program was accepted as market authority and resolved the market via CPI. Constraints: the authority PDA must remain System-owned with no data, because pm-AMM uses the authority as rent payer at market creation (about 0.04 SOL per market); pm-AMM has no instruction to change a market's authority later, so the adapter must create the markets; the creator-fee path and the full adapter were not tested, and the adapter itself is not built and is not in the repository; pm-AMM is upgradeable, so the test will be re-run before integration; pm-AMM markets need a duration of at least 300 seconds. If the adapter cannot work against pm-AMM's live program for any of those reasons — a pm-AMM upgrade, the creator-fee path, the authority-PDA constraints, or any other blocker found against the live program — C2 is delivered with that public write-up in place of the adapter; the other C2 items are unchanged.

Build and test (Anchor CLI not required): `npm ci`, `npm run build:program`, `npm test`. Localnet tests start a private `solana-test-validator` and do not contact devnet or mainnet.

**Technology stack**

- Rust, with `anchor-lang` 1.2.2 and `pyth-solana-receiver-sdk` 2.0.0 (which pulls `pythnet-sdk` 3.0.0). The toolchain was pinned at commit [`c913152`](https://github.com/solwhalelabs/pm-pyth-resolver/commit/c913152). The program crate is `pyth_resolver`; shared rules live in the dependency-free `resolver-core` crate.
- Program builds with `cargo-build-sbf` from the Solana/Agave CLI 4.4.x and runs on `solana-test-validator`. Host-side Rust tests need Rust 1.89 or newer.
- TypeScript verifier CLI (`pyth-resolve-verify`) using `@solana/web3.js`, Node.js 20 or newer.
- Python 3 `inspect-feed` script.
- GitHub Actions CI (workflow [ci.yml](https://github.com/solwhalelabs/pm-pyth-resolver/blob/e94e62c/.github/workflows/ci.yml)).
- Licence: MIT; willing to dual-license MIT/Apache 2.0 if the Foundation requires it.

**Proof-of-Concept (optional)**

The public repository is the proof of concept, on localnet only:

- Repo: [github.com/solwhalelabs/pm-pyth-resolver](https://github.com/solwhalelabs/pm-pyth-resolver) at commit [`e94e62c`](https://github.com/solwhalelabs/pm-pyth-resolver/commit/e94e62c8dab6e928b6691dc1477c7e97b9146fa6) ([README](https://github.com/solwhalelabs/pm-pyth-resolver/blob/e94e62c/README.md)).
- CI run [46177431773](https://github.com/solwhalelabs/pm-pyth-resolver/actions/runs/46177431773) is green on that commit (four jobs: rust, verifier, localnet, inspect-feed).
- Related prior work: [AutoCall](https://github.com/solwhalelabs/autocall).
- There is no recorded demo yet (that is C3) and no public program ID.

## 4. Budget Breakdown (Milestones)

The total requested is $5,400, in the three required categories: completed first version (beta) $3,600, maintenance $1,200 (6 months × $200), and user adoption $600 (2 independent integrations × $300).

### 4a. Completed First Version (Beta) — per component

Each completed component is one milestone, paid upon completion. 4a totals $3,600.

**C1 — Resolver program and tests — $1,800 (already delivered on localnet)**

Scope, delivered ahead of the 11 December 2026 README target, at commit `e94e62c`: the Anchor program and `resolver-core` crate, with the strict boundary rule as the default and bounded lag as a per-market opt-in, an on-chain evidence snapshot, a verifier CLI skeleton, and 58 tests, all passing. This is localnet only. There is no devnet or mainnet deployment and no public program ID. The verifier is a skeleton: it does not yet check a resolution against Pyth price history or confirm that the settlement transaction referenced the price account; those checks are C2. The reference host, the `solana-verify` build hash and the recorded demo are not done.

Testing plan (already executed at this commit): 58 tests, all passing and none of them touching the network — 16 core (outcome, boundary edges, lag window, confidence, parameters), 4 program host (the 237-byte `Resolution` layout, discriminator, error codes, receiver ids), 9 verifier (account decoders, the rules mirror, verifier PASS/FAIL, CLI exit codes), 25 localnet (happy paths and every rejection on a private validator), and 4 inspect-feed. The localnet suite includes one test per rejection reason (wrong owner, partial verification, wrong feed, a non-boundary-crossing update under the strict `prev_publish_time < expiry <= publish_time` rule, stale updates under the bounded-lag opt-in, wide confidence, and double settle) and one using a real captured devnet SOL/USD `PriceUpdateV2`. Public evidence: the repository and CI run [46177431773](https://github.com/solwhalelabs/pm-pyth-resolver/actions/runs/46177431773).

**C2 — Devnet deploy, full verifier, reference host, live receiver test, and pm-AMM adapter or write-up — $1,200 (target 18 December 2026)**

Building on the public README milestone table, C2 delivers:

- a devnet deploy and a public program ID;
- a test of the Core Compatible receiver against its live program (so far that receiver is accepted by owner id and tested only with a preloaded account);
- the full verifier CLI, including price-history and settlement-transaction checks;
- a reference host;
- the pm-AMM adapter, or a public write-up of why it cannot work (a pm-AMM upgrade, the creator-fee path, the authority-PDA constraints, or any other blocker found against the live program);
- a published `solana-verify` build hash, or a documented reason if the verifiable build is unavailable.

Testing plan: publish the devnet program ID and show the executable at that address; re-run the localnet suite so it still passes at the C2 commit; run the Core Compatible receiver test against the live receiver program, not only a preloaded account; extend verifier tests so the price-history check and the settlement-transaction check (that the settlement transaction referenced the price account) have passing automated coverage; test the reference host against a `Resolution` it can settle; before any adapter integration, re-run the localnet pm-AMM probe against the live program, and if the adapter cannot work, publish the write-up in place of the adapter. C2 does not include a mainnet deployment.

**C3 — Integration guide, recorded demo, and v0.1.0 tag — $600 (target 23 December 2026)**

Scope: an integration guide with a worked example, a recorded demo, and a `v0.1.0` tag.

Testing plan: the worked example in the guide can be followed from the public repository to create a market, resolve it, and run `pyth-resolve-verify` against the resulting `Resolution`; the recorded demo shows that same path on the devnet program from C2; the `v0.1.0` tag points at the C3 commit and includes the public verifier CLI. CI is green on the tagged commit.

### 4b. Maintenance — minimum 6 months

Total maintenance budget: $1,200, as six monthly milestones of $200. Maintenance begins the day after C3 is accepted, or on the start date in the grant agreement if that is later.

Maintenance covers managing issues, bugs, and necessary fixes to the Foundation's satisfaction, including Pyth SDK compatibility, via public GitHub issues on [github.com/solwhalelabs/pm-pyth-resolver](https://github.com/solwhalelabs/pm-pyth-resolver). Each month is a milestone, paid as a $200 portion of the total, on public evidence of that month's issue handling and compatibility work, or a public note that no issues were opened and the program still builds against the then-current Pyth Solana SDK.

### 4c. User Adoption

Total adoption budget: $600. The metric is two independent integrations, at $300 each.

An integration is a third-party program or application (not authored by SolWhale Labs) that settles markets via the resolver on devnet or mainnet, shown by a public repository or by settlement transactions. We have no users today and do not claim adoption; the target of two integrations is deliberately small.

Tracking: public GitHub evidence (a third-party repository, issue or pull request that depends on or CPIs into the resolver) and, once C2 has published a program ID, on-chain program usage (transactions that invoke the resolver or write `Resolution` accounts owned by it).

Payment follows the template's 25%-increment rule against the $600 category total. Because a single integration is binary, payment is $300 (50%) when the first integration is evidenced and $300 (100%) when the second is evidenced. Each integration is its own milestone in the table below.

### Milestone Summary Table

| # | Milestone / Deliverable | Success Criteria | Amount (USD) |
| --- | --- | --- | ---: |
| 1 | C1: resolver program and tests, delivered on localnet | Public repo at commit `e94e62c` (or later, if HEAD has moved and the test count and CI status are updated): Anchor program and `resolver-core`, evidence snapshot, verifier skeleton, 58 tests passing, CI green. Localnet only; no public program ID. | $1,800 |
| 2 | C2: devnet deploy, full verifier, reference host, live Core Compatible receiver test, pm-AMM adapter or public write-up, `solana-verify` hash or documented reason | Public devnet program ID; full `pyth-resolve-verify` with price-history and settlement-transaction checks; reference host; live Core Compatible receiver test; adapter in the repository, or a public write-up of the blocker; published `solana-verify` hash or documented reason. Target 18 December 2026. | $1,200 |
| 3 | C3: integration guide with a worked example, recorded demo, and `v0.1.0` tag | Guide with a worked example in the public repo; recorded demo of create, resolve and verify on the C2 devnet program; `v0.1.0` tag including the public verifier CLI; CI green on the tag. Target 23 December 2026. | $600 |
| 4 | Maintenance month 1 | Public issue handling and Pyth SDK compatibility for month 1 after C3 (or a public note that no issues were opened and the program still builds). | $200 |
| 5 | Maintenance month 2 | Same criteria, month 2. | $200 |
| 6 | Maintenance month 3 | Same criteria, month 3. | $200 |
| 7 | Maintenance month 4 | Same criteria, month 4. | $200 |
| 8 | Maintenance month 5 | Same criteria, month 5. | $200 |
| 9 | Maintenance month 6 | Same criteria, month 6. | $200 |
| 10 | Adoption: first independent integration | A third-party program or app settles markets via the resolver on devnet or mainnet, shown by a public repo or settlement transactions. | $300 |
| 11 | Adoption: second independent integration | A second such third-party integration, evidenced the same way. | $300 |
|  | **Total** |  | **$5,400** |

## 5. Acknowledgements

* ✔ The project will release a published production version by the end of the grant agreement. For this grant, that means a tagged v0.1.0 release with the public verifier CLI and a public devnet program ID (C2 and C3). A mainnet deployment and a paid audit are not in this grant.
* ✔ The project will be completely public and open-source.
* ✔ The team agrees to at least 6 months of maintenance.
* ✔ The team agrees to meet quantifiable user-adoption metrics.
