# pm-pyth-resolver design

Status: design, 28 Nov 2026. Nothing here is implemented yet. This document is written so
reviewers can find flaws before the code exists; changes are made in the open.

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

Parameters are immutable after creation.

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
  above 10 000, zero feed id, `policy` unknown, `BoundedLag` with `max_lag_secs = 0`).
- `resolve()`: permissionless. Accounts: the `Resolution` (writable), the `PriceUpdateV2`
  account, the resolver (signer, pays the fee). Applies §4, then writes the outcome and §2.2.

## 4. The six `resolve` checks

Each failure has its own error code; a rejected call changes nothing, so the market stays
`Pending` and can be resolved later with a valid update.

1. **Owner is the Pyth receiver.** The account owner must be the Pyth Solana Receiver program
   `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` (the owner observed on the devnet SOL/USD
   account on 28 Nov 2026), and the data must deserialize as `PriceUpdateV2`. Pyth's docs also
   describe a "Pyth Core Compatible" receiver whose price feed accounts receive the same
   sponsored updates; whether to accept its owner as well is an open question for M1 and will
   be decided with a test, not assumed. → `WrongOwner`, `InvalidPriceAccount`
2. **Full verification.** `verification_level` must be `Full` (all guardian signatures
   checked), not `Partial`. → `PartialVerification`
3. **Feed id.** `price_message.feed_id` must equal the market's `feed_id`. → `WrongFeedId`
4. **Boundary rule.** `prev_publish_time < expiry_ts <= publish_time`. Pyth documents this as
   the way to identify the single unique update for any moment in time (doc comment on
   `PriceFeedMessage.prev_publish_time` in `pythnet-sdk`). Under `BoundedLag` (§5) the rule is
   relaxed to `expiry_ts <= publish_time <= expiry_ts + max_lag_secs`, and `ev_boundary` records
   whether the strict rule held anyway. In both policies the program also requires the cluster
   clock to be at or after `expiry_ts` and `publish_time` not after the cluster clock.
   → `TooEarly`, `NotBoundaryUpdate`, `PriceAfterWindow`, `FuturePrice`
5. **Confidence ratio.** `conf × 10 000 <= price × max_conf_bps`, in integer arithmetic, with
   `price > 0` and the exponent in [-18, 0]. → `LowConfidence`, `NonPositivePrice`, `BadExponent`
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
`anchor-lang ^1.0.2` (crates.io, checked 28 Nov 2026). The program will use **Anchor 1.2.2** and
**pyth-solana-receiver-sdk 2.0.0** (crates.io: SDK 2.0.0 depends on `anchor-lang ^1.0.2`; 1.2.2
satisfies that range), on the Solana CLI / Agave toolchain, recorded in `Cargo.lock`. Anchor 0.30
is not compatible.

## 8. Verifier: `pyth-resolve-verify` (M2)

TypeScript CLI. Given a `Resolution` account (or a settlement transaction) it:

1. reads the evidence snapshot from the account;
2. checks the settlement transaction referenced `ev_price_account`, owned by the Pyth receiver;
3. re-runs the market's policy on the stored evidence with the same rules as the program;
4. prints PASS, or FAIL with a named reason (wrong feed, publish before expiry, not the boundary
   update, confidence too wide, outcome mismatch).

Because the evidence is on-chain, no Hermes call is needed. It uses `@solana/web3.js` and its own
`PriceUpdateV2` decoder. It does **not** use `@pythnetwork/price-service-client`, which npm marks
deprecated, nor `@pythnetwork/hermes-client`.

## 9. Integration paths

- **Read path:** a host program reads the `Resolution` account (fixed layout, owner check, PDA
  check) and settles itself once `status = Resolved`. A minimal reference host market is planned
  for M2.
- **pm-AMM authority-adapter path — UNVERIFIED.** pm-AMM accepts `resolveMarket` only from the
  market authority. An adapter would create markets whose authority is a PDA of an adapter
  program and CPI `resolveMarket` only after `resolve` has written the outcome. pm-AMM's SDK
  notes take `authority` as a plain public key in `initializeMarket` and describe
  `resolveMarket` as authority-only, but they do not say whether a PDA signing through CPI is
  accepted, and we have **not** verified that the deployed program accepts our PDA. A localnet test against the real pm-AMM
  program (cloned onto a local validator) will decide it, and the result is published either
  way. Until that test passes, nothing here promises the adapter.

## 10. Testing plan (M1)

- One localnet test per rejection reason: wrong owner, not a `PriceUpdateV2`, partial
  verification, wrong feed, resolve before expiry, not the boundary update, after the lag
  window, future publish time, wide confidence, non-positive price, double settle, and the
  missed-window case under both policies.
- Happy paths for YES, NO and an exact tie, plus one test against a real `PriceUpdateV2` captured
  from devnet.
- Tests run on a private `solana-test-validator` with preloaded accounts and no network access.
