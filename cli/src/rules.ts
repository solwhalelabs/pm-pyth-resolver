/**
 * TypeScript mirror of the `resolver-core` crate: the exact rules the on-chain program applies.
 * The verifier uses it to recompute an outcome independently of the program. Integer-only (BigInt).
 * Keep in sync with crates/resolver-core/src/lib.rs.
 */
export const BPS_DENOMINATOR = 10_000n;
export const MIN_EXPO = -18;
export const MAX_EXPO = 0;

export const POLICY = { Strict: 0, BoundedLag: 1 } as const;

export type Reject =
  | "TooEarly" | "PartialVerification" | "WrongFeedId" | "FuturePrice" | "PublishBeforeExpiry"
  | "NotBoundaryUpdate" | "PriceAfterWindow" | "NonPositivePrice" | "BadExponent" | "LowConfidence"
  | "InvalidParams" | "Overflow";
export type Outcome = "Yes" | "No";

export interface MarketParams {
  feedId: string;
  strike: bigint;
  strikeExpo: number;
  comparison: number;
  expiryTs: bigint;
  policy: number;
  maxLagSecs: number;
  maxConfBps: number;
}
export interface PriceObservation {
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  fullyVerified: boolean;
}
export interface Evaluation { outcome: Outcome; boundary: boolean }

export class RuleRejection extends Error {
  constructor(public reason: Reject) { super(`rejected: ${reason}`); this.name = "RuleRejection"; }
}
const reject = (r: Reject): never => { throw new RuleRejection(r); };

/** prev_publish_time < expiry <= publish_time: Pyth's rule for the single update at a moment. */
export const isBoundaryUpdate = (expiry: bigint, publish: bigint, prev: bigint) => prev < expiry && expiry <= publish;

export function compareToStrike(price: bigint, expo: number, strike: bigint, strikeExpo: number): Outcome {
  for (const e of [expo, strikeExpo]) if (e < MIN_EXPO || e > MAX_EXPO) reject("BadExponent");
  const target = Math.min(expo, strikeExpo);
  const a = price * 10n ** BigInt(expo - target);
  const b = strike * 10n ** BigInt(strikeExpo - target);
  return a > b ? "Yes" : "No";
}

/** Same order of checks as `resolver_core::evaluate`. Throws RuleRejection. */
export function evaluate(p: MarketParams, o: PriceObservation, now: bigint): Evaluation {
  if (now < p.expiryTs) reject("TooEarly");
  if (!o.fullyVerified) reject("PartialVerification");
  if (o.feedId.toLowerCase() !== p.feedId.toLowerCase()) reject("WrongFeedId");
  if (o.publishTime > now) reject("FuturePrice");
  if (o.publishTime < p.expiryTs) reject("PublishBeforeExpiry");
  const boundary = isBoundaryUpdate(p.expiryTs, o.publishTime, o.prevPublishTime);
  if (p.policy === POLICY.Strict) {
    if (!boundary) reject("NotBoundaryUpdate");
  } else if (p.policy === POLICY.BoundedLag) {
    if (o.publishTime > p.expiryTs + BigInt(p.maxLagSecs)) reject("PriceAfterWindow");
  } else reject("InvalidParams");
  if (o.price <= 0n) reject("NonPositivePrice");
  if (o.exponent < MIN_EXPO || o.exponent > MAX_EXPO) reject("BadExponent");
  if (o.conf * BPS_DENOMINATOR > o.price * BigInt(p.maxConfBps)) reject("LowConfidence");
  return { outcome: compareToStrike(o.price, o.exponent, p.strike, p.strikeExpo), boundary };
}
