/**
 * Decoder for the `Resolution` account written by the `pyth_resolver` program.
 * Fixed Borsh layout after the 8-byte Anchor discriminator sha256("account:Resolution")[0..8];
 * 237 bytes in total (see DESIGN.md section 2). A Rust unit test pins the same offsets.
 */
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import type { MarketParams } from "./rules";

export const RESOLUTION_DISCRIMINATOR = createHash("sha256").update("account:Resolution").digest().subarray(0, 8);
export const RESOLUTION_LEN = 237;
export const STATUS = { Pending: 0, Resolved: 1 } as const;
export const OUTCOME = { None: 0, Yes: 1, No: 2 } as const;

export interface Evidence {
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  postedSlot: bigint;
  priceAccount: PublicKey;
  boundary: boolean;
  resolveSlot: bigint;
  resolveTs: bigint;
  resolver: PublicKey;
}

export interface Resolution {
  version: number;
  bump: number;
  host: PublicKey;
  marketId: bigint;
  params: MarketParams;
  status: number;
  outcome: number;
  evidence: Evidence;
}

export function decodeResolution(data: Uint8Array): Resolution {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < RESOLUTION_LEN) throw new Error(`Resolution account too short: ${b.length} bytes, need ${RESOLUTION_LEN}`);
  if (!b.subarray(0, 8).equals(RESOLUTION_DISCRIMINATOR)) throw new Error("not a Resolution account (discriminator)");
  const pk = (o: number) => new PublicKey(b.subarray(o, o + 32));
  return {
    version: b[8],
    bump: b[9],
    host: pk(10),
    marketId: b.readBigUInt64LE(42),
    params: {
      feedId: b.subarray(50, 82).toString("hex"),
      strike: b.readBigInt64LE(82),
      strikeExpo: b.readInt32LE(90),
      comparison: b[94],
      expiryTs: b.readBigInt64LE(95),
      policy: b[103],
      maxLagSecs: b.readUInt32LE(104),
      maxConfBps: b.readUInt16LE(108),
    },
    status: b[110],
    outcome: b[111],
    evidence: {
      price: b.readBigInt64LE(112),
      conf: b.readBigUInt64LE(120),
      exponent: b.readInt32LE(128),
      publishTime: b.readBigInt64LE(132),
      prevPublishTime: b.readBigInt64LE(140),
      postedSlot: b.readBigUInt64LE(148),
      priceAccount: pk(156),
      boundary: b[188] === 1,
      resolveSlot: b.readBigUInt64LE(189),
      resolveTs: b.readBigInt64LE(197),
      resolver: pk(205),
    },
  };
}

export function resolutionPda(programId: PublicKey, host: PublicKey, marketId: bigint): [PublicKey, number] {
  const id = Buffer.alloc(8);
  id.writeBigUInt64LE(marketId);
  return PublicKey.findProgramAddressSync([Buffer.from("resolution"), host.toBuffer(), id], programId);
}
