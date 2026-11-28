//! `pyth_resolver`: resolves a binary "price above strike at expiry" market from a Pyth
//! pull-oracle `PriceUpdateV2` account and records the outcome, together with the evidence it
//! used, in a `Resolution` account that any host program can read.
//!
//! Flow: `create_market` stores the market parameters in a `Resolution` PDA with status
//! `Pending`. After expiry anyone may call `resolve` with a `PriceUpdateV2` account. The program
//! checks the account owner and type, the verification level, the feed id, the boundary rule
//! (or, per market, the bounded-lag window), the confidence ratio and that the market is not
//! settled yet, then writes the outcome and the evidence snapshot exactly once.
//!
//! See DESIGN.md for the rules and the trust assumptions.

use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::{PriceUpdateV2, VerificationLevel};
use resolver_core::{MarketParams, Outcome as CoreOutcome, Policy, PriceObservation, Reject};

declare_id!("8qDDw7Wh6L5MMqC3eXLpNS129qaqW5ki2AmW7WEzbtq7");

pub const RESOLUTION_SEED: &[u8] = b"resolution";
pub const RESOLUTION_VERSION: u8 = 1;

/// Pyth Solana Receiver programs whose `PriceUpdateV2` accounts are accepted. Both write the same
/// account layout and receive the same sponsored push updates (Pyth docs, "Pyth Core Upgrade"):
/// the original Pyth Core receiver (the SDK default) and the Pyth Core Compatible receiver (the
/// SDK's `pro-compatible` feature).
pub const PYTH_RECEIVER_CORE: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
pub const PYTH_RECEIVER_CORE_COMPATIBLE: Pubkey = pubkey!("rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp");

pub const STATUS_PENDING: u8 = 0;
pub const STATUS_RESOLVED: u8 = 1;

pub const OUTCOME_NONE: u8 = 0;
/// Settlement price strictly above the strike.
pub const OUTCOME_YES: u8 = 1;
/// Settlement price at or below the strike.
pub const OUTCOME_NO: u8 = 2;

pub const POLICY_STRICT: u8 = 0;
pub const POLICY_BOUNDED_LAG: u8 = 1;

#[program]
pub mod pyth_resolver {
    use super::*;

    /// Create a pending market. The `Resolution` PDA is derived from the host and a host-chosen
    /// `market_id`, so the same host cannot reuse an id.
    pub fn create_market(ctx: Context<CreateMarket>, market_id: u64, args: CreateMarketArgs) -> Result<()> {
        let policy = Policy::from_u8(args.policy).ok_or(error!(ResolverError::InvalidParams))?;
        let params = MarketParams {
            feed_id: args.feed_id,
            strike: args.strike,
            strike_expo: args.strike_expo,
            comparison: args.comparison,
            expiry_ts: args.expiry_ts,
            policy,
            max_lag_secs: args.max_lag_secs,
            max_conf_bps: args.max_conf_bps,
        };
        resolver_core::validate_params(&params).map_err(to_err)?;

        let r = &mut ctx.accounts.resolution;
        r.version = RESOLUTION_VERSION;
        r.bump = ctx.bumps.resolution;
        r.host = ctx.accounts.host.key();
        r.market_id = market_id;
        r.feed_id = args.feed_id;
        r.strike = args.strike;
        r.strike_expo = args.strike_expo;
        r.comparison = args.comparison;
        r.expiry_ts = args.expiry_ts;
        r.policy = args.policy;
        r.max_lag_secs = args.max_lag_secs;
        r.max_conf_bps = args.max_conf_bps;
        r.status = STATUS_PENDING;
        r.outcome = OUTCOME_NONE;
        Ok(())
    }

    /// Resolve a pending market from a `PriceUpdateV2` account. Permissionless: the checks, not
    /// the caller, decide whether the update is acceptable. A rejected call changes nothing.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let clock = Clock::get()?;
        let r = &mut ctx.accounts.resolution;

        // Check 6 (cheap, first): not already settled.
        require!(r.status == STATUS_PENDING, ResolverError::AlreadyResolved);
        let params = r.params()?;
        resolver_core::check_expired(&params, clock.unix_timestamp).map_err(to_err)?;

        // Check 1: owner is a Pyth Solana Receiver program, and the data is a PriceUpdateV2.
        let info = &ctx.accounts.price_update;
        require!(
            *info.owner == PYTH_RECEIVER_CORE || *info.owner == PYTH_RECEIVER_CORE_COMPATIBLE,
            ResolverError::WrongOwner
        );
        let update = {
            let data = info.try_borrow_data()?;
            PriceUpdateV2::try_deserialize(&mut &data[..]).map_err(|_| error!(ResolverError::InvalidPriceAccount))?
        };
        let m = &update.price_message;

        // Checks 2 to 5: verification level, feed id, boundary rule or lag window, confidence.
        let obs = PriceObservation {
            feed_id: m.feed_id,
            price: m.price,
            conf: m.conf,
            exponent: m.exponent,
            publish_time: m.publish_time,
            prev_publish_time: m.prev_publish_time,
            fully_verified: matches!(update.verification_level, VerificationLevel::Full),
        };
        let eval = resolver_core::evaluate(&params, &obs, clock.unix_timestamp).map_err(to_err)?;

        r.status = STATUS_RESOLVED;
        r.outcome = match eval.outcome {
            CoreOutcome::Yes => OUTCOME_YES,
            CoreOutcome::No => OUTCOME_NO,
        };
        r.ev_price = m.price;
        r.ev_conf = m.conf;
        r.ev_exponent = m.exponent;
        r.ev_publish_time = m.publish_time;
        r.ev_prev_publish_time = m.prev_publish_time;
        r.ev_posted_slot = update.posted_slot;
        r.ev_price_account = info.key();
        r.ev_boundary = eval.boundary;
        r.resolve_slot = clock.slot;
        r.resolve_ts = clock.unix_timestamp;
        r.resolver = ctx.accounts.resolver.key();

        emit!(MarketResolved {
            resolution: r.key(),
            outcome: r.outcome,
            price: m.price,
            conf: m.conf,
            exponent: m.exponent,
            publish_time: m.publish_time,
            prev_publish_time: m.prev_publish_time,
            posted_slot: update.posted_slot,
            price_account: info.key(),
            boundary: eval.boundary,
            resolve_slot: clock.slot,
            resolve_ts: clock.unix_timestamp,
        });
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct CreateMarketArgs {
    pub feed_id: [u8; 32],
    pub strike: i64,
    pub strike_expo: i32,
    /// 0 = Above (YES if price > strike; a tie resolves NO).
    pub comparison: u8,
    pub expiry_ts: i64,
    /// 0 = Strict, 1 = BoundedLag.
    pub policy: u8,
    /// BoundedLag only (must be 0 under Strict).
    pub max_lag_secs: u32,
    pub max_conf_bps: u16,
}

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CreateMarket<'info> {
    #[account(
        init,
        payer = host,
        space = 8 + Resolution::INIT_SPACE,
        seeds = [RESOLUTION_SEED, host.key().as_ref(), &market_id.to_le_bytes()],
        bump
    )]
    pub resolution: Account<'info, Resolution>,
    #[account(mut)]
    pub host: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(mut)]
    pub resolution: Account<'info, Resolution>,
    /// CHECK: owner (Pyth Solana Receiver) and account type (PriceUpdateV2) are checked in the
    /// handler so each failure has its own error code.
    pub price_update: UncheckedAccount<'info>,
    pub resolver: Signer<'info>,
}

/// Market parameters plus, once resolved, the outcome and the evidence snapshot. Fixed layout
/// (Borsh, after the 8-byte Anchor discriminator), 237 bytes in total; see DESIGN.md section 2.
#[account]
#[derive(InitSpace, Debug)]
pub struct Resolution {
    pub version: u8,
    pub bump: u8,
    pub host: Pubkey,
    pub market_id: u64,
    pub feed_id: [u8; 32],
    pub strike: i64,
    pub strike_expo: i32,
    pub comparison: u8,
    pub expiry_ts: i64,
    pub policy: u8,
    pub max_lag_secs: u32,
    pub max_conf_bps: u16,
    /// 0 = pending, 1 = resolved.
    pub status: u8,
    /// 0 = none, 1 = YES (above strike), 2 = NO (at or below strike).
    pub outcome: u8,
    // Evidence snapshot (written by `resolve`).
    pub ev_price: i64,
    pub ev_conf: u64,
    pub ev_exponent: i32,
    pub ev_publish_time: i64,
    pub ev_prev_publish_time: i64,
    pub ev_posted_slot: u64,
    /// The PriceUpdateV2 account used for settlement.
    pub ev_price_account: Pubkey,
    /// Whether `prev_publish_time < expiry <= publish_time` held for the settling update.
    pub ev_boundary: bool,
    pub resolve_slot: u64,
    pub resolve_ts: i64,
    pub resolver: Pubkey,
}

impl Resolution {
    pub fn params(&self) -> Result<MarketParams> {
        Ok(MarketParams {
            feed_id: self.feed_id,
            strike: self.strike,
            strike_expo: self.strike_expo,
            comparison: self.comparison,
            expiry_ts: self.expiry_ts,
            policy: Policy::from_u8(self.policy).ok_or(error!(ResolverError::InvalidParams))?,
            max_lag_secs: self.max_lag_secs,
            max_conf_bps: self.max_conf_bps,
        })
    }
    pub fn is_resolved(&self) -> bool {
        self.status == STATUS_RESOLVED
    }
    /// `Some(true)` for YES, `Some(false)` for NO, `None` while pending.
    pub fn resolved_yes(&self) -> Option<bool> {
        match (self.status, self.outcome) {
            (STATUS_RESOLVED, OUTCOME_YES) => Some(true),
            (STATUS_RESOLVED, OUTCOME_NO) => Some(false),
            _ => None,
        }
    }
}

#[event]
pub struct MarketResolved {
    pub resolution: Pubkey,
    pub outcome: u8,
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub posted_slot: u64,
    pub price_account: Pubkey,
    pub boundary: bool,
    pub resolve_slot: u64,
    pub resolve_ts: i64,
}

/// Error codes are assigned in declaration order starting at 6000. Do not reorder.
#[error_code]
pub enum ResolverError {
    #[msg("market is not expired yet")]
    TooEarly,
    #[msg("market is already resolved")]
    AlreadyResolved,
    #[msg("price account is not owned by a Pyth Solana Receiver program")]
    WrongOwner,
    #[msg("price account is not a PriceUpdateV2 account")]
    InvalidPriceAccount,
    #[msg("price update is only partially verified")]
    PartialVerification,
    #[msg("price feed id does not match the market")]
    WrongFeedId,
    #[msg("price publish time is after the cluster clock")]
    FuturePrice,
    #[msg("price was published before the market expiry")]
    PublishBeforeExpiry,
    #[msg("price update is not the one crossing the expiry (prev_publish_time >= expiry)")]
    NotBoundaryUpdate,
    #[msg("price was published after the bounded-lag window")]
    PriceAfterWindow,
    #[msg("price is zero or negative")]
    NonPositivePrice,
    #[msg("price exponent out of range")]
    BadExponent,
    #[msg("confidence interval too wide relative to price")]
    LowConfidence,
    #[msg("invalid market parameters")]
    InvalidParams,
    #[msg("arithmetic overflow")]
    Overflow,
}

fn to_err(r: Reject) -> Error {
    match r {
        Reject::TooEarly => error!(ResolverError::TooEarly),
        Reject::PartialVerification => error!(ResolverError::PartialVerification),
        Reject::WrongFeedId => error!(ResolverError::WrongFeedId),
        Reject::FuturePrice => error!(ResolverError::FuturePrice),
        Reject::PublishBeforeExpiry => error!(ResolverError::PublishBeforeExpiry),
        Reject::NotBoundaryUpdate => error!(ResolverError::NotBoundaryUpdate),
        Reject::PriceAfterWindow => error!(ResolverError::PriceAfterWindow),
        Reject::NonPositivePrice => error!(ResolverError::NonPositivePrice),
        Reject::BadExponent => error!(ResolverError::BadExponent),
        Reject::LowConfidence => error!(ResolverError::LowConfidence),
        Reject::InvalidParams => error!(ResolverError::InvalidParams),
        Reject::Overflow => error!(ResolverError::Overflow),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The fixed layout documented in DESIGN.md and decoded by the TypeScript verifier.
    #[test]
    fn resolution_layout_is_fixed() {
        let r = Resolution {
            version: 1,
            bump: 2,
            host: Pubkey::new_from_array([3; 32]),
            market_id: 0x0102030405060708,
            feed_id: [4; 32],
            strike: -5,
            strike_expo: -6,
            comparison: 0,
            expiry_ts: 7,
            policy: 1,
            max_lag_secs: 9,
            max_conf_bps: 10,
            status: 1,
            outcome: 2,
            ev_price: 11,
            ev_conf: 12,
            ev_exponent: -8,
            ev_publish_time: 13,
            ev_prev_publish_time: 14,
            ev_posted_slot: 15,
            ev_price_account: Pubkey::new_from_array([5; 32]),
            ev_boundary: true,
            resolve_slot: 16,
            resolve_ts: 17,
            resolver: Pubkey::new_from_array([6; 32]),
        };
        let mut buf = Vec::new();
        r.try_serialize(&mut buf).unwrap();
        assert_eq!(buf.len(), 237);
        assert_eq!(8 + Resolution::INIT_SPACE, 237);
        assert_eq!(&buf[8..10], &[1, 2]);
        assert_eq!(&buf[10..42], &[3u8; 32]);
        assert_eq!(&buf[42..50], &0x0102030405060708u64.to_le_bytes());
        assert_eq!(&buf[50..82], &[4u8; 32]);
        assert_eq!(&buf[82..90], &(-5i64).to_le_bytes());
        assert_eq!(&buf[90..94], &(-6i32).to_le_bytes());
        assert_eq!(buf[94], 0);
        assert_eq!(&buf[95..103], &7i64.to_le_bytes());
        assert_eq!(buf[103], 1);
        assert_eq!(&buf[104..108], &9u32.to_le_bytes());
        assert_eq!(&buf[108..110], &10u16.to_le_bytes());
        assert_eq!(&buf[110..112], &[1, 2]);
        assert_eq!(&buf[112..120], &11i64.to_le_bytes());
        assert_eq!(&buf[120..128], &12u64.to_le_bytes());
        assert_eq!(&buf[128..132], &(-8i32).to_le_bytes());
        assert_eq!(&buf[132..140], &13i64.to_le_bytes());
        assert_eq!(&buf[140..148], &14i64.to_le_bytes());
        assert_eq!(&buf[148..156], &15u64.to_le_bytes());
        assert_eq!(&buf[156..188], &[5u8; 32]);
        assert_eq!(buf[188], 1);
        assert_eq!(&buf[189..197], &16u64.to_le_bytes());
        assert_eq!(&buf[197..205], &17i64.to_le_bytes());
        assert_eq!(&buf[205..237], &[6u8; 32]);
        let back = Resolution::try_deserialize(&mut &buf[..]).unwrap();
        assert_eq!(back.resolved_yes(), Some(false));
        assert!(back.is_resolved());
    }

    #[test]
    fn receiver_ids_match_the_sdk_features() {
        // The SDK default receiver is the Pyth Core receiver; the other id is its `pro-compatible` id.
        assert_eq!(PYTH_RECEIVER_CORE, pyth_solana_receiver_sdk::ID);
        assert_ne!(PYTH_RECEIVER_CORE, PYTH_RECEIVER_CORE_COMPATIBLE);
    }

    #[test]
    fn discriminator_is_sha256_of_account_name() {
        // sha256("account:Resolution")[..8]; the TypeScript verifier computes the same value.
        use anchor_lang::Discriminator;
        assert_eq!(Resolution::DISCRIMINATOR, &[31, 13, 235, 201, 17, 66, 5, 138]);
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(u32::from(ResolverError::TooEarly), 6000);
        assert_eq!(u32::from(ResolverError::AlreadyResolved), 6001);
        assert_eq!(u32::from(ResolverError::Overflow), 6014);
    }
}
