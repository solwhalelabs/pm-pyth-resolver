/**
 * Pyth `PriceUpdateV2` account encoding and decoding (dependency-free).
 *
 * Layout (Anchor/Borsh): 8 discriminator | 32 write_authority | verification_level
 * (0x00 num_signatures = Partial, 0x01 = Full) | feed_id 32 | price i64 | conf u64 | exponent i32 |
 * publish_time i64 | prev_publish_time i64 | ema_price i64 | ema_conf u64 | posted_slot u64.
 * Accounts are allocated at 134 bytes (the Partial size), so a Full account has one trailing byte.
 *
 * Ported from the off-chain validator used by the AutoCall keeper; the on-chain program applies
 * the same checks through the `resolver-core` crate.
 */

/** Original Pyth Core Solana Receiver (default in pyth-solana-receiver-sdk). */
export const PYTH_RECEIVER_CORE = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
/** Pyth Core Compatible Solana Receiver (`pro-compatible` feature of the SDK). */
export const PYTH_RECEIVER_CORE_COMPATIBLE = "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp";
export const PYTH_RECEIVERS = [PYTH_RECEIVER_CORE, PYTH_RECEIVER_CORE_COMPATIBLE] as const;

/** sha256("account:PriceUpdateV2")[0..8] */
export const PRICE_UPDATE_V2_DISCRIMINATOR = Buffer.from("22f123639d7ef4cd", "hex");
export const PRICE_UPDATE_V2_LEN = 134;

/** Pyth price feed ids (hex) for the feeds used in tests and examples. */
export const FEED_IDS = {
  SOL_USD: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  BTC_USD: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH_USD: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
} as const;

export interface PriceUpdateV2 {
  writeAuthority: Buffer;
  fullyVerified: boolean;
  numSignatures?: number;
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
  postedSlot: bigint;
}

export class PriceUpdateDecodeError extends Error {
  constructor(public reason: string, msg: string) {
    super(`not a valid PriceUpdateV2 (${reason}): ${msg}`);
    this.name = "PriceUpdateDecodeError";
  }
}

export function decodePriceUpdateV2(data: Uint8Array): PriceUpdateV2 {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 8 || !b.subarray(0, 8).equals(PRICE_UPDATE_V2_DISCRIMINATOR)) {
    throw new PriceUpdateDecodeError("discriminator", "wrong account discriminator");
  }
  if (b.length < 41) throw new PriceUpdateDecodeError("length", `${b.length} bytes`);
  const level = b[40];
  let o: number;
  let numSignatures: number | undefined;
  if (level === 1) o = 41;
  else if (level === 0) { numSignatures = b[41]; o = 42; }
  else throw new PriceUpdateDecodeError("verification", `unknown verification level ${level}`);
  if (b.length < o + 92) throw new PriceUpdateDecodeError("length", `${b.length} bytes, need ${o + 92}`);
  return {
    writeAuthority: Buffer.from(b.subarray(8, 40)),
    fullyVerified: level === 1,
    numSignatures,
    feedId: b.subarray(o, o + 32).toString("hex"),
    price: b.readBigInt64LE(o + 32),
    conf: b.readBigUInt64LE(o + 40),
    exponent: b.readInt32LE(o + 48),
    publishTime: b.readBigInt64LE(o + 52),
    prevPublishTime: b.readBigInt64LE(o + 60),
    emaPrice: b.readBigInt64LE(o + 68),
    emaConf: b.readBigUInt64LE(o + 76),
    postedSlot: b.readBigUInt64LE(o + 84),
  };
}

export interface EncodeOpts {
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint | number;
  /** Defaults to publishTime - 1. */
  prevPublishTime?: bigint | number;
  partial?: boolean;
  writeAuthority?: Buffer;
  postedSlot?: bigint;
}

/** Build PriceUpdateV2 bytes (134 bytes, like accounts posted by the receiver). For tests and fixtures. */
export function encodePriceUpdateV2(e: EncodeOpts): Buffer {
  const out = Buffer.alloc(PRICE_UPDATE_V2_LEN);
  PRICE_UPDATE_V2_DISCRIMINATOR.copy(out, 0);
  (e.writeAuthority ?? Buffer.alloc(32, 1)).copy(out, 8);
  let o = 41;
  if (e.partial) { out[40] = 0; out[41] = 5; o = 42; } else out[40] = 1;
  const feed = Buffer.from(e.feedId, "hex");
  if (feed.length !== 32) throw new Error("feedId must be 32 bytes hex");
  feed.copy(out, o);
  const pt = BigInt(e.publishTime);
  out.writeBigInt64LE(e.price, o + 32);
  out.writeBigUInt64LE(e.conf, o + 40);
  out.writeInt32LE(e.exponent, o + 48);
  out.writeBigInt64LE(pt, o + 52);
  out.writeBigInt64LE(e.prevPublishTime === undefined ? pt - 1n : BigInt(e.prevPublishTime), o + 60);
  out.writeBigInt64LE(e.price, o + 68);
  out.writeBigUInt64LE(e.conf, o + 76);
  out.writeBigUInt64LE(e.postedSlot ?? 1n, o + 84);
  return out;
}
