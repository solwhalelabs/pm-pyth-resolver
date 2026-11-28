//! Pure resolution rules for a binary "price above strike at expiry" market.
//!
//! This crate has no dependencies, so the exact same rules are compiled into the on-chain
//! `pyth_resolver` program and exercised by fast host-side unit tests. The checks are a port of
//! the off-chain PriceUpdateV2 validation used by the AutoCall keeper (feed id, verification
//! level, positive price, exponent range, confidence ratio, future publish time), plus the
//! on-chain boundary rule from DESIGN.md: `prev_publish_time < expiry <= publish_time`.
//!
//! Ownership and account-type checks need account data and are done by the program before
//! these rules run.

#![cfg_attr(not(test), no_std)]

/// Basis-point denominator used for the confidence ratio.
pub const BPS_DENOMINATOR: u128 = 10_000;
/// Largest confidence ratio a market may be configured with (100%).
pub const MAX_CONF_BPS_LIMIT: u16 = 10_000;
/// Supported exponent range for the Pyth price and for the strike.
pub const MIN_EXPO: i32 = -18;
pub const MAX_EXPO: i32 = 0;

/// Market comparison: YES if price > strike. A tie resolves NO (AutoCall's documented rule).
pub const COMPARISON_ABOVE: u8 = 0;

/// Which update may settle the market.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    /// Only the single update that crosses the expiry: `prev_publish_time < expiry <= publish_time`.
    Strict,
    /// Any update with `expiry <= publish_time <= expiry + max_lag_secs` (per-market opt-in).
    BoundedLag,
}

impl Policy {
    pub fn from_u8(v: u8) -> Option<Policy> {
        match v {
            0 => Some(Policy::Strict),
            1 => Some(Policy::BoundedLag),
            _ => None,
        }
    }
    pub fn as_u8(self) -> u8 {
        match self {
            Policy::Strict => 0,
            Policy::BoundedLag => 1,
        }
    }
}

/// Why a resolution attempt (or market configuration) was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    /// The cluster clock is before the market expiry.
    TooEarly,
    /// The price update was only partially verified (not all Wormhole guardian signatures checked).
    PartialVerification,
    /// The price account's feed id is not the market's feed id.
    WrongFeedId,
    /// publish_time is after the cluster clock.
    FuturePrice,
    /// publish_time is before the expiry (the update does not cover the expiry).
    PublishBeforeExpiry,
    /// Strict policy: the update is not the one crossing the expiry (prev_publish_time >= expiry).
    NotBoundaryUpdate,
    /// BoundedLag policy: publish_time is later than expiry + max_lag_secs.
    PriceAfterWindow,
    /// Price is zero or negative.
    NonPositivePrice,
    /// Exponent outside [-18, 0].
    BadExponent,
    /// conf / price is above the market's limit.
    LowConfidence,
    /// Invalid market parameters.
    InvalidParams,
    /// Arithmetic overflow while normalising values.
    Overflow,
}

/// Market parameters that the resolver enforces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarketParams {
    pub feed_id: [u8; 32],
    /// Strike as `strike * 10^strike_expo`.
    pub strike: i64,
    pub strike_expo: i32,
    pub comparison: u8,
    /// Unix seconds. Resolution is allowed at or after this time.
    pub expiry_ts: i64,
    pub policy: Policy,
    /// BoundedLag only: latest accepted publish_time is `expiry_ts + max_lag_secs`.
    pub max_lag_secs: u32,
    /// Maximum conf/price ratio in basis points (e.g. 100 = 1%).
    pub max_conf_bps: u16,
}

/// The fields of a Pyth `PriceFeedMessage` / `PriceUpdateV2` the resolver needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PriceObservation {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    /// True when the PriceUpdateV2 verification level is `Full`.
    pub fully_verified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Settlement price strictly above the strike.
    Yes,
    /// Settlement price at or below the strike.
    No,
}

/// Result of a successful evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Evaluation {
    pub outcome: Outcome,
    /// True when `prev_publish_time < expiry <= publish_time` held (always true under Strict).
    pub boundary: bool,
}

/// Validate market parameters at creation time.
pub fn validate_params(p: &MarketParams) -> Result<(), Reject> {
    if p.strike <= 0 || p.expiry_ts <= 0 || p.comparison != COMPARISON_ABOVE {
        return Err(Reject::InvalidParams);
    }
    if p.strike_expo < MIN_EXPO || p.strike_expo > MAX_EXPO {
        return Err(Reject::InvalidParams);
    }
    if p.max_conf_bps == 0 || p.max_conf_bps > MAX_CONF_BPS_LIMIT {
        return Err(Reject::InvalidParams);
    }
    if p.feed_id == [0u8; 32] {
        return Err(Reject::InvalidParams);
    }
    match p.policy {
        Policy::Strict if p.max_lag_secs != 0 => return Err(Reject::InvalidParams),
        Policy::BoundedLag if p.max_lag_secs == 0 => return Err(Reject::InvalidParams),
        _ => {}
    }
    Ok(())
}

/// `prev_publish_time < expiry <= publish_time`: Pyth's rule for the single update at a moment.
pub fn is_boundary_update(expiry_ts: i64, publish_time: i64, prev_publish_time: i64) -> bool {
    prev_publish_time < expiry_ts && expiry_ts <= publish_time
}

/// `now` must be at or after expiry.
pub fn check_expired(p: &MarketParams, now: i64) -> Result<(), Reject> {
    if now < p.expiry_ts {
        Err(Reject::TooEarly)
    } else {
        Ok(())
    }
}

/// Check a price observation against the market and the cluster clock and return the outcome.
/// Order: expiry reached, verification level, feed id, timing (boundary rule or lag window),
/// price sign and exponent, confidence ratio. Each failure has its own variant.
pub fn evaluate(p: &MarketParams, o: &PriceObservation, now: i64) -> Result<Evaluation, Reject> {
    check_expired(p, now)?;
    if !o.fully_verified {
        return Err(Reject::PartialVerification);
    }
    if o.feed_id != p.feed_id {
        return Err(Reject::WrongFeedId);
    }
    if o.publish_time > now {
        return Err(Reject::FuturePrice);
    }
    if o.publish_time < p.expiry_ts {
        return Err(Reject::PublishBeforeExpiry);
    }
    let boundary = is_boundary_update(p.expiry_ts, o.publish_time, o.prev_publish_time);
    match p.policy {
        Policy::Strict => {
            if !boundary {
                return Err(Reject::NotBoundaryUpdate);
            }
        }
        Policy::BoundedLag => {
            let latest = p.expiry_ts.checked_add(p.max_lag_secs as i64).ok_or(Reject::Overflow)?;
            if o.publish_time > latest {
                return Err(Reject::PriceAfterWindow);
            }
        }
    }
    if o.price <= 0 {
        return Err(Reject::NonPositivePrice);
    }
    if o.exponent < MIN_EXPO || o.exponent > MAX_EXPO {
        return Err(Reject::BadExponent);
    }
    // conf / price <= max_conf_bps / 10_000, compared in integers (same exponent on both).
    let lhs = (o.conf as u128).checked_mul(BPS_DENOMINATOR).ok_or(Reject::Overflow)?;
    let rhs = (o.price as u128).checked_mul(p.max_conf_bps as u128).ok_or(Reject::Overflow)?;
    if lhs > rhs {
        return Err(Reject::LowConfidence);
    }
    let outcome = outcome(o.price, o.exponent, p.strike, p.strike_expo)?;
    Ok(Evaluation { outcome, boundary })
}

/// Compare `price * 10^expo` with `strike * 10^strike_expo` exactly, using i128.
pub fn outcome(price: i64, expo: i32, strike: i64, strike_expo: i32) -> Result<Outcome, Reject> {
    if expo < MIN_EXPO || expo > MAX_EXPO || strike_expo < MIN_EXPO || strike_expo > MAX_EXPO {
        return Err(Reject::BadExponent);
    }
    // Bring both to the smaller (more negative) exponent.
    let target = if expo < strike_expo { expo } else { strike_expo };
    let scale = |v: i64, e: i32| -> Result<i128, Reject> {
        let shift = (e - target) as u32; // 0..=18
        (v as i128).checked_mul(10i128.pow(shift)).ok_or(Reject::Overflow)
    };
    let a = scale(price, expo)?;
    let b = scale(strike, strike_expo)?;
    Ok(if a > b { Outcome::Yes } else { Outcome::No })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FEED: [u8; 32] = [7u8; 32];
    const OTHER: [u8; 32] = [9u8; 32];
    const EXPIRY: i64 = 1_800_000_000;
    const NOW: i64 = EXPIRY + 100;

    fn strict() -> MarketParams {
        MarketParams {
            feed_id: FEED,
            strike: 70_000_000_000, // 70_000.0 with expo -6
            strike_expo: -6,
            comparison: COMPARISON_ABOVE,
            expiry_ts: EXPIRY,
            policy: Policy::Strict,
            max_lag_secs: 0,
            max_conf_bps: 100,
        }
    }
    fn lag() -> MarketParams {
        MarketParams { policy: Policy::BoundedLag, max_lag_secs: 60, ..strict() }
    }
    /// An update that crosses the expiry: prev just before, publish just after.
    fn obs() -> PriceObservation {
        PriceObservation {
            feed_id: FEED,
            price: 7_012_345_678_000, // 70_123.45678 with expo -8
            conf: 1_000_000_000,      // 10.0 (0.014%)
            exponent: -8,
            publish_time: EXPIRY + 2,
            prev_publish_time: EXPIRY - 1,
            fully_verified: true,
        }
    }
    fn ok(p: &MarketParams, o: &PriceObservation) -> Evaluation {
        evaluate(p, o, NOW).unwrap()
    }
    fn err(p: &MarketParams, o: &PriceObservation) -> Reject {
        evaluate(p, o, NOW).unwrap_err()
    }

    #[test]
    fn happy_path_yes() {
        assert_eq!(ok(&strict(), &obs()), Evaluation { outcome: Outcome::Yes, boundary: true });
    }
    #[test]
    fn happy_path_no() {
        let o = PriceObservation { price: 6_900_000_000_000, ..obs() };
        assert_eq!(ok(&strict(), &o).outcome, Outcome::No);
    }
    #[test]
    fn tie_resolves_no() {
        let o = PriceObservation { price: 7_000_000_000_000, ..obs() };
        assert_eq!(ok(&strict(), &o).outcome, Outcome::No);
        assert_eq!(outcome(7_000_000_000_001, -8, 70_000_000_000, -6), Ok(Outcome::Yes));
    }
    #[test]
    fn too_early() {
        assert_eq!(evaluate(&strict(), &obs(), EXPIRY - 1), Err(Reject::TooEarly));
        assert_eq!(check_expired(&strict(), EXPIRY), Ok(()));
    }
    #[test]
    fn wrong_feed() {
        assert_eq!(err(&strict(), &PriceObservation { feed_id: OTHER, ..obs() }), Reject::WrongFeedId);
    }
    #[test]
    fn partial_verification() {
        assert_eq!(err(&strict(), &PriceObservation { fully_verified: false, ..obs() }), Reject::PartialVerification);
    }
    #[test]
    fn publish_before_expiry() {
        let o = PriceObservation { publish_time: EXPIRY - 1, prev_publish_time: EXPIRY - 2, ..obs() };
        assert_eq!(err(&strict(), &o), Reject::PublishBeforeExpiry);
        assert_eq!(err(&lag(), &o), Reject::PublishBeforeExpiry);
    }
    #[test]
    fn strict_boundary_edges() {
        // expiry == publish_time is accepted when prev is earlier.
        let at = PriceObservation { publish_time: EXPIRY, prev_publish_time: EXPIRY - 1, ..obs() };
        assert!(ok(&strict(), &at).boundary);
        // expiry == prev_publish_time: the earlier update owns the expiry, this one is rejected.
        let prev_eq = PriceObservation { publish_time: EXPIRY + 1, prev_publish_time: EXPIRY, ..obs() };
        assert_eq!(err(&strict(), &prev_eq), Reject::NotBoundaryUpdate);
        // prev_publish_time == publish_time (failed aggregation slot) is rejected.
        let same = PriceObservation { publish_time: EXPIRY + 5, prev_publish_time: EXPIRY + 5, ..obs() };
        assert_eq!(err(&strict(), &same), Reject::NotBoundaryUpdate);
        // a later update, whose prev is after the expiry, is rejected.
        let later = PriceObservation { publish_time: EXPIRY + 40, prev_publish_time: EXPIRY + 39, ..obs() };
        assert_eq!(err(&strict(), &later), Reject::NotBoundaryUpdate);
        // prev_publish_time much earlier than expiry is still the boundary update.
        let gap = PriceObservation { publish_time: EXPIRY + 3, prev_publish_time: EXPIRY - 500, ..obs() };
        assert!(ok(&strict(), &gap).boundary);
    }
    #[test]
    fn missed_window_strict_rejects_but_bounded_lag_accepts() {
        let later = PriceObservation { publish_time: EXPIRY + 40, prev_publish_time: EXPIRY + 39, ..obs() };
        assert_eq!(err(&strict(), &later), Reject::NotBoundaryUpdate);
        let e = ok(&lag(), &later);
        assert_eq!(e.outcome, Outcome::Yes);
        assert!(!e.boundary, "evidence must record that the strict rule did not hold");
        assert!(ok(&lag(), &obs()).boundary);
    }
    #[test]
    fn bounded_lag_window_edges() {
        let edge = PriceObservation { publish_time: EXPIRY + 60, prev_publish_time: EXPIRY + 59, ..obs() };
        assert!(evaluate(&lag(), &edge, EXPIRY + 100).is_ok());
        let late = PriceObservation { publish_time: EXPIRY + 61, prev_publish_time: EXPIRY + 60, ..obs() };
        assert_eq!(evaluate(&lag(), &late, EXPIRY + 100), Err(Reject::PriceAfterWindow));
    }
    #[test]
    fn future_price() {
        let o = PriceObservation { publish_time: NOW + 1, prev_publish_time: NOW, ..obs() };
        assert_eq!(err(&lag(), &o), Reject::FuturePrice);
        assert_eq!(err(&strict(), &o), Reject::FuturePrice);
    }
    #[test]
    fn non_positive_and_bad_expo() {
        for price in [0, -1] {
            assert_eq!(err(&strict(), &PriceObservation { price, ..obs() }), Reject::NonPositivePrice);
        }
        for exponent in [1, -19] {
            assert_eq!(err(&strict(), &PriceObservation { exponent, ..obs() }), Reject::BadExponent);
        }
    }
    #[test]
    fn confidence_boundary() {
        // 1% of 70_123.45678 = 701.2345678 -> raw 70_123_456_780
        let at = PriceObservation { conf: 70_123_456_780, ..obs() };
        assert!(evaluate(&strict(), &at, NOW).is_ok());
        let over = PriceObservation { conf: 70_123_456_781, ..obs() };
        assert_eq!(err(&strict(), &over), Reject::LowConfidence);
    }
    #[test]
    fn params_validation() {
        assert_eq!(validate_params(&strict()), Ok(()));
        assert_eq!(validate_params(&lag()), Ok(()));
        let bad = |p: MarketParams| validate_params(&p);
        assert_eq!(bad(MarketParams { strike: 0, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { strike_expo: 2, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { max_conf_bps: 0, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { max_conf_bps: 10_001, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { feed_id: [0; 32], ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { expiry_ts: 0, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { comparison: 1, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { max_lag_secs: 5, ..strict() }), Err(Reject::InvalidParams));
        assert_eq!(bad(MarketParams { max_lag_secs: 0, ..lag() }), Err(Reject::InvalidParams));
    }
    #[test]
    fn policy_codes_round_trip() {
        assert_eq!(Policy::from_u8(0), Some(Policy::Strict));
        assert_eq!(Policy::from_u8(1), Some(Policy::BoundedLag));
        assert_eq!(Policy::from_u8(2), None);
        assert_eq!(Policy::Strict.as_u8(), 0);
        assert_eq!(Policy::BoundedLag.as_u8(), 1);
    }
    #[test]
    fn extreme_values_do_not_overflow() {
        assert_eq!(outcome(i64::MAX, 0, i64::MAX, -18), Ok(Outcome::Yes));
        assert_eq!(outcome(1, -18, i64::MAX, 0), Ok(Outcome::No));
        let o = PriceObservation { price: i64::MAX, conf: u64::MAX, exponent: 0, ..obs() };
        assert_eq!(err(&MarketParams { strike_expo: 0, ..strict() }, &o), Reject::LowConfidence);
    }
}
