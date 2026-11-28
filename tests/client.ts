/** Minimal hand-written client for the pyth_resolver instructions (Anchor wire format). */
import { createHash } from "node:crypto";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { resolutionPda } from "../cli/src/resolution";

export const PROGRAM_ID = new PublicKey("8qDDw7Wh6L5MMqC3eXLpNS129qaqW5ki2AmW7WEzbtq7");
const ixDisc = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

/** Custom error codes, in declaration order of `ResolverError` (Anchor offset 6000). */
export const ERR = {
  TooEarly: 6000, AlreadyResolved: 6001, WrongOwner: 6002, InvalidPriceAccount: 6003, PartialVerification: 6004,
  WrongFeedId: 6005, FuturePrice: 6006, PublishBeforeExpiry: 6007, NotBoundaryUpdate: 6008, PriceAfterWindow: 6009,
  NonPositivePrice: 6010, BadExponent: 6011, LowConfidence: 6012, InvalidParams: 6013, Overflow: 6014,
} as const;

export const POLICY_STRICT = 0;
export const POLICY_BOUNDED_LAG = 1;

export interface MarketArgs {
  feedId: string; strike: bigint; strikeExpo: number; comparison: number; expiryTs: bigint;
  policy: number; maxLagSecs: number; maxConfBps: number;
}

export function createMarketIx(host: PublicKey, marketId: bigint, a: MarketArgs): { ix: TransactionInstruction; resolution: PublicKey } {
  const [resolution] = resolutionPda(PROGRAM_ID, host, marketId);
  const d = Buffer.alloc(8 + 8 + 32 + 8 + 4 + 1 + 8 + 1 + 4 + 2);
  let o = 0;
  ixDisc("create_market").copy(d, o); o += 8;
  d.writeBigUInt64LE(marketId, o); o += 8;
  Buffer.from(a.feedId, "hex").copy(d, o); o += 32;
  d.writeBigInt64LE(a.strike, o); o += 8;
  d.writeInt32LE(a.strikeExpo, o); o += 4;
  d.writeUInt8(a.comparison, o); o += 1;
  d.writeBigInt64LE(a.expiryTs, o); o += 8;
  d.writeUInt8(a.policy, o); o += 1;
  d.writeUInt32LE(a.maxLagSecs, o); o += 4;
  d.writeUInt16LE(a.maxConfBps, o);
  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolution, isSigner: false, isWritable: true },
      { pubkey: host, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: d,
  });
  return { ix, resolution };
}

export function resolveIx(resolution: PublicKey, priceUpdate: PublicKey, resolver: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolution, isSigner: false, isWritable: true },
      { pubkey: priceUpdate, isSigner: false, isWritable: false },
      { pubkey: resolver, isSigner: true, isWritable: false },
    ],
    data: Buffer.from(ixDisc("resolve")),
  });
}

/** Send and confirm; returns the custom program error code, or null on success. Never throws on program errors. */
export async function send(conn: Connection, ix: TransactionInstruction, signers: Keypair[]): Promise<{ err: number | null; raw: unknown; sig: string }> {
  const tx = new Transaction().add(ix);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  const raw = res.value.err;
  if (!raw) return { err: null, raw, sig };
  const ie = (raw as { InstructionError?: [number, unknown] }).InstructionError;
  const custom = ie && typeof ie[1] === "object" && ie[1] !== null ? (ie[1] as { Custom?: number }).Custom : undefined;
  return { err: custom ?? -1, raw, sig };
}
