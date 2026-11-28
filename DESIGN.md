# pm-pyth-resolver design

Status: M1 (localnet only). The program, the shared rules crate and the verifier skeleton are
implemented and tested on a local validator; there is no devnet or mainnet deployment. §4 to §8
describe what the code does; the README lists exactly what works today. This document was first
written before the code and changed where the first build taught us something; the changes are
in the commit history.

## 1. Goal and scope

A standalone, permissionless Solana program (`pyth_resolver`) that settles a binary market
"is the price of feed F above strike S at expiry T?" from a Pyth pull-oracle `PriceUpdateV2`
account, and records the outcome plus the evidence it used in a `Resolution` account that any
host program can read.

Out of scope: trading, custody of funds, fees, a token, mainnet operation, posting historical
updates from Hermes (it requires a Pyth API key, see §5.1).

## 2. Accounts

### 2.1 `Resolution` (one PDA per market)

Seeds: `["resolution", host, market_id (u64 little-endian)]`, where `host` is the signer that
creates the market (a wallet or a host program's PDA). Anchor account with an 8-byte
discriminator, fixed layout so hosts can read it without the crate:

| Field | Type | Set at | Meaning |
| --- | --- | --- | --- |
| `version` | u8 | create | layout version, starts at 1 |
| `bump` | u8 | create | PDA bump |
| `host` | Pubkey | create | creator of the market |
| `market_id` | u64 | create | host-chosen id |
| `feed_id` | [u8; 32] | create | Pyth price feed id |
| `strike` | i64 | create | strike mantissa |
| `strike_expo` | i32 | create | strike = `strike × 10^strike_expo`, exponent in [-18, 0] |
| `comparison` | u8 | create | `0 = Above`: YES if price > strike; a tie resolves NO (AutoCall's documented rule) |
| `expiry_ts` | i64 | create | unix seconds |
| `policy` | u8 | create | `0 = Strict` (boundary update only), `1 = BoundedLag` (§5) |
| `max_lag_secs` | u32 | create | BoundedLag only: latest accepted `publish_time` is `expiry_ts + max_lag_secs` |
| `max_conf_bps` | u16 | create | maximum `conf / price` in basis points, 1..=10 000 |
| `status` | u8 | resolve | `0 = Pending`, `1 = Resolved` |
| `outcome` | u8 | resolve | `0 = None`, `1 = Yes`, `2 = No` |
| **evidence snapshot** | | resolve | see §2.2 |

Parameters are immutable after creation. The account is 237 bytes including the 8-byte Anchor
discriminator `sha256("account:Resolution")[..8]`. Byte offsets (including the discriminator):
`version` 8, `bump` 9, `host` 10, `market_id` 42, `feed_id` 50, `strike` 82, `strike_expo` 90,
`comparison` 94, `expiry_ts` 95, `policy` 103, `max_lag_secs` 104, `max_conf_bps` 108,
`status` 110, `outcome` 111, `ev_price` 112, `ev_conf` 120, `ev_exponent` 128,
`ev_publish_time` 132, `ev_prev_publish_time` 140, `ev_posted_slot` 148, `ev_price_account` 156,
`ev_boundary` 188, `resolve_slot` 189, `resolve_ts` 197, `resolver` 205. A Rust unit test pins
these offsets and the TypeScript decoder uses them.

### 2.2 Evidence snapshot (written on-chain at resolve time)

The push-feed account keeps only its latest update and is overwritten, and Hermes requires a Pyth
API key (§5.1), so the program copies everything a verifier needs into the `Resolution` account:

| Field | Type | Source |
| --- | --- | --- |
| `ev_price` | i64 | `price_message.price` |
| `ev_conf` | u64 | `price_message.conf` |
| `ev_exponent` | i32 | `price_message.exponent` |
| `ev_publish_time` | i64 | `price_message.publish_time` |
| `ev_prev_publish_time` | i64 | `price_message.prev_publish_time` |
| `ev_posted_slot` | u64 | `PriceUpdateV2.posted_slot` |
| `ev_price_account` | Pubkey | the `PriceUpdateV2` account used |
| `ev_boundary` | bool | whether `prev_publish_time < expiry <= publish_time` held |
| `resolve_slot` | u64 | `Clock.slot` |
| `resolve_ts` | i64 | `Clock.unix_timestamp` |
| `resolver` | Pubkey | the signer who paid for `resolve` |

A `MarketResolved` event with the same fields is also emitted, but the account is the source of
truth because logs can be truncated.

## 3. Instructions

- `create_market(market_id, params)`: creates the `Resolution` PDA with status `Pending`.
  Rejects invalid parameters (non-positive strike, exponent out of range, `max_conf_bps` 0 or
  above 10 000, zero feed id, `comparison` other than 0, `expiry_ts` not positive, `policy`
  unknown, `Strict` with `max_lag_secs != 0`, `BoundedLag` with `max_lag_secs = 0`).
  → `InvalidParams`
- `resolve()`: permissionless. Accounts: the `Resolution` (writable), the `PriceUpdateV2`
  account, the resolver (signer, pays the fee). Applies §4, then writes the outcome and §2.2.

## 4. The six `resolve` checks

Each failure has its own error code; a rejected call changes nothing, so the market stays
`Pending` and can be resolved later with a valid update. The list is in the order of the
design; the code evaluates the cheap checks first (6, then the expiry clock), then 1, then the
rest in order 2, 3, 4, 5. Error codes are `ResolverError` in declaration order from 6000.

1. **Owner is the Pyth receiver.** The account owner must be the Pyth Solana Receiver program
   `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` (the owner observed on the devnet SOL/USD
   account on 28 Nov 2026) **or** the Pyth Core Compatible receiver
   `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp`, and the data must deserialize as
   `PriceUpdateV2`. Decision (M1): both owners are accepted. Pyth's docs say sponsored updates
   reach the price feed accounts of both programs and that both contracts keep the same
   interface, and `pyth-solana-receiver-sdk` 2.0.0 uses the same `PriceUpdateV2` type for both
   (its `pro-compatible` feature only switches the program id). A localnet test confirms an
   account owned by the Compatible receiver id is accepted and that a system-owned or
   forged-owner account is rejected. The test uses a preloaded account; we have not run the
   Compatible receiver program itself. → `WrongOwner`, `InvalidPriceAccount`
2. **Full verification.** `verification_level` must be `Full` (all guardian signatures
   checked), not `Partial`. → `PartialVerification`
3. **Feed id.** `price_message.feed_id` must equal the market's `feed_id`. → `WrongFeedId`
4. **Boundary rule.** `prev_publish_time < expiry_ts <= publish_time`. Pyth documents this as
   the way to identify the single unique update for any moment in time (doc comment on
   `PriceFeedMessage.prev_publish_time` in `pythnet-sdk`). Under `BoundedLag` (§5) the rule is
   relaxed to `expiry_ts <= publish_time <= expiry_ts + max_lag_secs`, and `ev_boundary` records
   whether the strict rule held anyway. `Strict` is the default; `BoundedLag` is an explicit
   per-market choice at creation. In both policies the program also requires the cluster clock
   to be at or after `expiry_ts`, `publish_time` not after the cluster clock, and `publish_time`
   not before `expiry_ts`. → `TooEarly`, `FuturePrice`, `PublishBeforeExpiry`,
   `NotBoundaryUpdate` (strict: `prev_publish_time >= expiry_ts`), `PriceAfterWindow`
   (bounded lag: `publish_time > expiry_ts + max_lag_secs`)
5. **Confidence ratio.** `conf × 10 000 <= price × max_conf_bps`, in integer arithmetic, with
   `price > 0` and the exponent in [-18, 0]. The price-sign and exponent checks run before the
   ratio. → `NonPositivePrice`, `BadExponent`, `LowConfidence`
6. **No double settle.** `status` must be `Pending`. → `AlreadyResolved`

Outcome: compare `price × 10^exponent` with `strike × 10^strike_expo` exactly (both scaled to
the smaller exponent in i128). Strictly greater is YES, otherwise NO.

Pyth's comment also notes that `prev_publish_time` can equal `publish_time` on a slot where
aggregation failed. The strict rule then rejects that update (it is not `prev < t`), which is
the conservative outcome; the test suite covers it.

## 5. Known limitation: the missed window, and the bounded-lag policy

A price feed (push) account holds only its latest update. Under `Strict`, the only acceptable
update is the one that crosses the expiry. If nobody calls `resolve` before the next update
overwrites it, every later `resolve` is rejected with `NotBoundaryUpdate` and the market stays
`Pending`. AutoCall's measured devnet settlements saw the first post-expiry update 18 s to 63 s
after expiry, and successive devnet SOL/USD updates were about 31 s apart in our reads, so the
window is real but short.

Mitigations in scope:

- **`BoundedLag`, a per-market choice made at creation.** Any Full-verified update with
  `expiry <= publish_time <= expiry + max_lag_secs` is accepted. This trades the strict
  "single update" property for liveness: within the window the resolver chooses which update to
  submit. Hosts that pick it should keep `max_lag_secs` short, and the evidence snapshot plus
  `ev_boundary` make the choice visible afterwards.
- **Tests and docs for the missed-window case** under both policies, so hosts know what
  happens.

Not in scope: posting a specific historical update. That would need Hermes, which requires a
Pyth API key (§5.1), and a resolver that cannot be run with free public infrastructure is not a
public good.

### 5.1 Source: Hermes requires an API key

Pyth's developer documentation states that every request to `hermes.pyth.network` needs a Pyth
API key since 26 Aug 2026:

- https://docs.pyth.network/pro/pyth-core-upgrade (also served as `.mdx`): "Hermes now requires
  a Pyth API Key." and "Required for everyone who calls Hermes. ... Send the key in an
  `Authorization: Bearer` header. Without it, requests fail with authentication errors."
- https://docs.pyth.network/llms-price-feeds-core.txt: "Since **August 26, 2026**, every
  `hermes.pyth.network` request requires a Pyth API Key. ... The on-chain Pyth contracts stay
  permissionless and need no key."

Our own observation, to show it is not only documentation: on 28 Nov 2026 at 20:26 (Asia/Nicosia),
an unauthenticated
`GET https://hermes.pyth.network/v2/updates/price/latest?ids[]=ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`
(SOL/USD) returned HTTP 401 with body `unauthorized`. The feed-metadata route
`GET /v2/price_feeds?query=sol&asset_type=crypto` returned HTTP 200 without a key in the same
minute, so the requirement applies to price data, not to all routes. We did not test a keyed
request and hold no key. We make no claim about what a keyed Hermes request returns, including
how far back it can serve a price at a given time.

Related, confirmed on Pyth's developer forum: on 15 Nov 2026 Pyth deprecated the sponsored
Solana push updates for a list of feeds that includes Crypto.BTC/USD and Crypto.ETH/USD, and on
18 Nov 2026 confirmed they "have now been paused"
([Deprecation Notice - Push Feeds (Solana)](https://dev-forum.pyth.network/t/deprecation-notice-push-feeds-solana-november-15th-2026/863)).
Those shard-0 accounts no longer advance unless someone runs a price pusher (which needs a Pyth
Pro API key). The resolver never treats a stale account as valid: it is rejected by check 4.

## 6. Trust assumptions

- Settlement is only as good as the Pyth update and the per-market policy. The program never
  invents or interpolates a price.
- Pyth's receiver program and Wormhole guardian verification are trusted; the program checks
  the account owner and the `Full` verification level, not the signatures themselves.
- Someone must submit and pay for `resolve`. Anyone can; no key is privileged. A host or keeper
  normally cranks it.
- Under `Strict`, the outcome is unique for a given feed and expiry. Under `BoundedLag`, a
  resolver may choose among the updates inside the window; this is disclosed per market.
- Wrong feed, stale feeds or loose limits lead to a rejected or late settlement, never a silent
  one.
- Not audited. Localnet and devnet only.

## 7. Toolchain

`pyth-solana-receiver-sdk` 1.x depends on `anchor-lang ^0.32.1`; 2.0.0 depends on
`anchor-lang ^1.0.2` (crates.io, checked 28 Nov 2026). Decided on the first build: **Anchor
`anchor-lang` 1.2.2 with `pyth-solana-receiver-sdk` 2.0.0** (which pulls `pythnet-sdk` 3.0.0;
1.2.2 satisfies the SDK's `^1.0.2` range), pinned in `Cargo.lock`. Anchor 0.30 is not compatible
with either SDK line, and the Anchor CLI is not used: the program is built with `cargo-build-sbf`
from the Solana/Agave CLI (4.4.2 on the build machine, platform-tools v1.57) and the tests use a
hand-written client. Host-side Rust tests need Rust 1.89 or newer (the `anchor-lang` 1.2.2
minimum).

## 8. Verifier: `pyth-resolve-verify` (M1 skeleton, full tool in M2)

TypeScript CLI. Given a `Resolution` account (files from `solana account --output json`, or an
RPC URL and the account address) it:

1. reads the evidence snapshot from the account (M1, implemented);
2. re-runs the market's policy on the stored evidence at `resolve_ts` with the same rules as the
   program, and recomputes the outcome and the boundary flag (M1, implemented);
3. optionally cross-checks the price account named in the evidence, as information only, because
   a push-feed account is overwritten by newer updates (M1, implemented);
4. prints PASS, or FAIL with a named reason (stored evidence fails a rule, outcome mismatch,
   boundary flag mismatch, not resolved);
5. checks the settlement transaction referenced `ev_price_account`, owned by the Pyth receiver,
   and compares the settlement with Pyth's price history (M2, not implemented; `--history` exits
   with code 3).

The evidence does not record the verification level; the program refuses anything but `Full`,
and the verifier assumes it. Because the evidence is on-chain, no Hermes call is needed. It uses
`@solana/web3.js` and its own `PriceUpdateV2` decoder. It does **not** use
`@pythnetwork/price-service-client`, which npm marks deprecated, nor
`@pythnetwork/hermes-client`.

## 9. Integration paths

- **Read path:** a host program reads the `Resolution` account (fixed layout, owner check, PDA
  check) and settles itself once `status = Resolved`. A minimal reference host market is planned
  for M2.
- **pm-AMM authority-adapter path: verified on localnet against the devnet pm-AMM snapshot of
  28 Nov 2026 (feasibility only; the adapter itself is not built).** pm-AMM accepts
  `resolveMarket` only from the market authority. A throwaway probe program (not part of this
  repository) ran against a local validator holding the real pm-AMM program cloned read-only
  from devnet, with nothing sent to devnet. A PDA derived from the probe program was accepted as
  `market.authority` when the market was created by CPI (`initializeMarket`, PDA signing with
  `invoke_signed`), and the same PDA then resolved that market through a CPI to `resolveMarket`
  (the market ended `resolved = true`). A random keypair calling `resolveMarket` directly was
  still rejected with `Unauthorized`, so the PDA's signature is what satisfies the check.
  Constraints found:
  - The authority PDA must stay **System-owned with no data**. pm-AMM's `initializeMarket` uses
    the authority as the rent payer (about 0.04 SOL per market for the market account, the two
    mints, the vault and the metadata accounts). A PDA assigned to another program failed at
    create with `ExternalAccountLamportSpend`. Any adapter state (the Pyth check, a market
    registry) therefore has to live in separate program-owned accounts.
  - pm-AMM has **no set-authority instruction**, so a market created with a keypair authority
    cannot be handed to a PDA later; the adapter must create the markets.
  - pm-AMM requires markets to last **at least 300 s** (a 60 s market fails with
    `InvalidDuration`).
  - **Not tested:** the creator-fee path (pm-AMM's `swap` expects the creator fee token account
    to be owned by `market.authority`, so a PDA authority would need its own token account) and
    the full adapter (verifying a Pyth price before issuing the CPI, and running against
    mainnet pm-AMM).
  - pm-AMM is an **upgradeable** program. The result applies to the snapshot of 28 Nov 2026;
    re-run the test before relying on it.

## 10. Tests (M1)

Counts by suite are in the README. The localnet suite runs on a private `solana-test-validator`
with preloaded accounts and no network access, and covers:

- one test per rejection reason: wrong owner (system-owned and forged owner), not a
  `PriceUpdateV2`, partial verification, wrong feed (synthetic and the real snapshot), resolve
  before expiry, publish before expiry, not the boundary update (later update, `prev ==
  expiry`, `prev == publish`), after the lag window, future publish time, wide confidence,
  non-positive price, bad exponent, double settle, and invalid market parameters;
- the missed-window case under both policies, including `ev_boundary = false` for a bounded-lag
  settlement;
- happy paths for YES, NO and an exact tie (NO), exact boundary values (publish at expiry,
  confidence at the limit, lag window edge), and acceptance of the Pyth Core Compatible owner;
- K3: one test resolves against a real `PriceUpdateV2` captured from devnet (SOL/USD, publish
  time 1795865799) and checks its evidence fields;
- the verifier PASSes real on-chain resolutions over RPC and FAILs tampered copies.

Rust unit tests cover the rules crate and pin the `Resolution` layout; the verifier and the
`inspect-feed` script have offline tests.
