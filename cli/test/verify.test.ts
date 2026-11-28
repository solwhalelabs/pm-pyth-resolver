// Offline tests for the pyth-resolve-verify skeleton (no validator, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { decodePriceUpdateV2, encodePriceUpdateV2, FEED_IDS, PYTH_RECEIVER_CORE, PriceUpdateDecodeError } from "../src/price-update";
import { decodeResolution, OUTCOME, RESOLUTION_DISCRIMINATOR, RESOLUTION_LEN, STATUS } from "../src/resolution";
import { compareToStrike, evaluate, POLICY, RuleRejection, type MarketParams, type PriceObservation } from "../src/rules";
import { verifyResolution } from "../src/verify";
import { run } from "../pyth-resolve-verify";

const SNAP = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "tests", "fixtures", "pyth-sol-usd-devnet.json"), "utf8"));
const E = 1_800_000_000n;
const P: MarketParams = { feedId: FEED_IDS.SOL_USD, strike: 100n, strikeExpo: 0, comparison: 0, expiryTs: E, policy: POLICY.Strict, maxLagSecs: 0, maxConfBps: 100 };
const LAG: MarketParams = { ...P, policy: POLICY.BoundedLag, maxLagSecs: 60 };
const O: PriceObservation = { feedId: FEED_IDS.SOL_USD, price: 150_00000000n, conf: 5_000_000n, exponent: -8, publishTime: E + 2n, prevPublishTime: E - 1n, fullyVerified: true };
const NOW = E + 10n;
const LATE = E + 100n;
const why = (fn: () => unknown) => { try { fn(); } catch (e) { assert.ok(e instanceof RuleRejection, String(e)); return e.reason; } assert.fail("expected rejection"); };

interface RB { status: number; outcome: number; params?: MarketParams; price?: bigint; conf?: bigint; expo?: number; pt?: bigint; prev?: bigint; boundary?: boolean; resolveTs?: bigint; priceKey?: PublicKey }
/** Build Resolution bytes in the program's layout (237 bytes). */
function resolutionBytes(o: RB): Buffer {
  const p = o.params ?? P;
  const b = Buffer.alloc(RESOLUTION_LEN);
  RESOLUTION_DISCRIMINATOR.copy(b, 0);
  b[8] = 1; b[9] = 255;
  Keypair.generate().publicKey.toBuffer().copy(b, 10);
  b.writeBigUInt64LE(7n, 42);
  Buffer.from(p.feedId, "hex").copy(b, 50);
  b.writeBigInt64LE(p.strike, 82); b.writeInt32LE(p.strikeExpo, 90); b[94] = p.comparison; b.writeBigInt64LE(p.expiryTs, 95);
  b[103] = p.policy; b.writeUInt32LE(p.maxLagSecs, 104); b.writeUInt16LE(p.maxConfBps, 108);
  b[110] = o.status; b[111] = o.outcome;
  b.writeBigInt64LE(o.price ?? O.price, 112); b.writeBigUInt64LE(o.conf ?? O.conf, 120); b.writeInt32LE(o.expo ?? O.exponent, 128);
  b.writeBigInt64LE(o.pt ?? O.publishTime, 132); b.writeBigInt64LE(o.prev ?? O.prevPublishTime, 140); b.writeBigUInt64LE(5n, 148);
  (o.priceKey ?? priceKey).toBuffer().copy(b, 156);
  b[188] = (o.boundary ?? true) ? 1 : 0;
  b.writeBigUInt64LE(99n, 189); b.writeBigInt64LE(o.resolveTs ?? NOW, 197);
  Keypair.generate().publicKey.toBuffer().copy(b, 205);
  return b;
}
const priceKey = Keypair.generate().publicKey;
const priceData = encodePriceUpdateV2({ ...O, publishTime: O.publishTime });
const resolved = (over: Partial<RB> = {}) => resolutionBytes({ status: STATUS.Resolved, outcome: OUTCOME.Yes, ...over });
const failed = (data: Buffer, acct?: { address: string; owner: string; data: Buffer }) =>
  verifyResolution(data, acct).checks.filter((c) => !c.ok && !c.info).map((c) => c.name);

test("PriceUpdateV2 decoder reads the real devnet snapshot (same values as the AutoCall validator test)", () => {
  const p = decodePriceUpdateV2(Buffer.from(SNAP.account.data[0], "base64"));
  assert.equal(p.feedId, FEED_IDS.SOL_USD);
  assert.equal(p.fullyVerified, true);
  assert.equal(p.publishTime, 1795865799n);
  assert.equal(p.prevPublishTime, 1795865798n);
  assert.ok(Math.abs(Number(p.price) * 10 ** p.exponent - 70.77377305) < 1e-9);
});

test("PriceUpdateV2 encode/decode round-trip, Full and Partial; bad input rejected", () => {
  for (const partial of [false, true]) {
    const d = decodePriceUpdateV2(encodePriceUpdateV2({ ...O, partial }));
    assert.equal(d.fullyVerified, !partial);
    assert.equal(d.price, O.price); assert.equal(d.conf, O.conf); assert.equal(d.exponent, O.exponent); assert.equal(d.publishTime, O.publishTime);
  }
  const bad = encodePriceUpdateV2(O); bad[0] ^= 1;
  assert.throws(() => decodePriceUpdateV2(bad), PriceUpdateDecodeError);
  assert.throws(() => decodePriceUpdateV2(encodePriceUpdateV2(O).subarray(0, 100)), PriceUpdateDecodeError);
});

test("rules mirror resolver-core: outcome and every rejection under the strict policy", () => {
  assert.deepEqual(evaluate(P, O, NOW), { outcome: "Yes", boundary: true });
  assert.equal(evaluate(P, { ...O, price: 100_00000000n }, NOW).outcome, "No");
  assert.equal(why(() => evaluate(P, O, E - 1n)), "TooEarly");
  assert.equal(why(() => evaluate(P, { ...O, fullyVerified: false }, NOW)), "PartialVerification");
  assert.equal(why(() => evaluate(P, { ...O, feedId: FEED_IDS.BTC_USD }, NOW)), "WrongFeedId");
  assert.equal(why(() => evaluate(P, { ...O, publishTime: NOW + 1n, prevPublishTime: NOW }, NOW)), "FuturePrice");
  assert.equal(why(() => evaluate(P, { ...O, publishTime: E - 1n, prevPublishTime: E - 2n }, NOW)), "PublishBeforeExpiry");
  assert.equal(why(() => evaluate(P, { ...O, publishTime: E + 40n, prevPublishTime: E + 39n }, LATE)), "NotBoundaryUpdate");
  assert.equal(why(() => evaluate(P, { ...O, publishTime: E + 1n, prevPublishTime: E }, LATE)), "NotBoundaryUpdate");
  assert.equal(why(() => evaluate(P, { ...O, price: 0n }, NOW)), "NonPositivePrice");
  assert.equal(why(() => evaluate(P, { ...O, exponent: 1 }, NOW)), "BadExponent");
  assert.equal(why(() => evaluate(P, { ...O, conf: 1_50000001n }, NOW)), "LowConfidence");
  assert.equal(evaluate(P, { ...O, conf: 1_50000000n }, NOW).outcome, "Yes");
  assert.equal(compareToStrike(7_000_000_000_001n, -8, 70_000_000_000n, -6), "Yes");
  assert.equal(compareToStrike(7_000_000_000_000n, -8, 70_000_000_000n, -6), "No");
});

test("rules: bounded-lag accepts a missed-window update and records that the strict rule did not hold", () => {
  const later = { ...O, publishTime: E + 40n, prevPublishTime: E + 39n };
  assert.deepEqual(evaluate(LAG, later, LATE), { outcome: "Yes", boundary: false });
  assert.equal(evaluate(LAG, { ...later, publishTime: E + 60n, prevPublishTime: E + 59n }, E + 100n).boundary, false);
  assert.equal(why(() => evaluate(LAG, { ...later, publishTime: E + 61n, prevPublishTime: E + 60n }, E + 100n)), "PriceAfterWindow");
  assert.equal(why(() => evaluate({ ...P, policy: 9 }, O, NOW)), "InvalidParams");
});

test("Resolution decoder reads the program layout (237 bytes)", () => {
  const r = decodeResolution(resolved());
  assert.equal(RESOLUTION_LEN, 237);
  assert.equal(r.status, STATUS.Resolved);
  assert.equal(r.marketId, 7n);
  assert.deepEqual(r.params, P);
  assert.equal(r.evidence.priceAccount.toBase58(), priceKey.toBase58());
  assert.equal(r.evidence.prevPublishTime, O.prevPublishTime);
  assert.equal(r.evidence.postedSlot, 5n);
  assert.equal(r.evidence.boundary, true);
  assert.equal(r.evidence.resolveSlot, 99n);
  assert.throws(() => decodeResolution(Buffer.alloc(RESOLUTION_LEN)), /discriminator/);
  assert.throws(() => decodeResolution(Buffer.alloc(10)), /too short/);
});

test("verifier passes a consistent resolution from the on-chain evidence alone", () => {
  const rep = verifyResolution(resolved());
  assert.ok(rep.ok, JSON.stringify(rep.checks));
  assert.equal(rep.recomputed, "Yes");
  const lag = verifyResolution(resolved({ params: LAG, pt: E + 40n, prev: E + 39n, boundary: false, resolveTs: LATE }));
  assert.ok(lag.ok, JSON.stringify(lag.checks));
});

test("verifier fails on a tampered outcome, tampered evidence, wrong boundary flag, bad window or pending status", () => {
  assert.deepEqual(failed(resolved({ outcome: OUTCOME.No })), ["outcome"]);
  assert.deepEqual(failed(resolved({ boundary: false })), ["boundary-flag"]);
  assert.ok(failed(resolved({ price: 0n })).includes("rules"));
  assert.ok(failed(resolved({ conf: 10_00000000n })).includes("rules"));
  assert.ok(failed(resolved({ resolveTs: E - 5n })).includes("rules"));
  assert.ok(failed(resolved({ pt: E - 5n, prev: E - 6n })).includes("rules"));
  assert.ok(failed(resolved({ pt: E + 40n, prev: E + 39n, resolveTs: LATE })).includes("rules")); // strict market, missed-window update
  assert.ok(failed(resolved({ status: STATUS.Pending, outcome: OUTCOME.None })).includes("status"));
});

test("verifier cross-check of the price account is informational and its owner and address are checked", () => {
  const ok = { address: priceKey.toBase58(), owner: PYTH_RECEIVER_CORE, data: priceData };
  assert.ok(verifyResolution(resolved(), ok).ok);
  const overwritten = { ...ok, data: encodePriceUpdateV2({ ...O, price: 151_00000000n, publishTime: E + 90n }) };
  const rep = verifyResolution(resolved(), overwritten);
  assert.ok(rep.ok, "an overwritten push-feed account is not a failure");
  assert.match(rep.checks.find((c) => c.name === "price-account-now")!.detail, /different update/);
  assert.deepEqual(failed(resolved(), { ...ok, owner: "11111111111111111111111111111111" }), ["owner"]);
  assert.deepEqual(failed(resolved(), { ...ok, address: Keypair.generate().publicKey.toBase58() }), ["price-account"]);
});

test("CLI: file mode exit codes, --json, --history is M2 (exit 3), usage errors (exit 2)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prv-"));
  const write = (name: string, pubkey: string, owner: string, data: Buffer) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, JSON.stringify({ pubkey, account: { lamports: 1, data: [data.toString("base64"), "base64"], owner, executable: false, rentEpoch: 0, space: data.length } }));
    return f;
  };
  try {
    const prog = "8qDDw7Wh6L5MMqC3eXLpNS129qaqW5ki2AmW7WEzbtq7";
    const rf = write("r.json", Keypair.generate().publicKey.toBase58(), prog, resolved());
    const pf = write("p.json", priceKey.toBase58(), PYTH_RECEIVER_CORE, priceData);
    const bad = write("bad.json", Keypair.generate().publicKey.toBase58(), prog, resolved({ outcome: OUTCOME.No }));
    const ok = await run(["--resolution-file", rf]);
    assert.equal(ok.code, 0, ok.out); assert.match(ok.out, /RESULT: PASS/);
    const withPrice = await run(["--resolution-file", rf, "--price-file", pf]);
    assert.equal(withPrice.code, 0, withPrice.out); assert.match(withPrice.out, /INFO price-account-now/);
    const j = await run(["--resolution-file", rf, "--json"]);
    assert.equal(JSON.parse(j.out).ok, true);
    const f = await run(["--resolution-file", bad]);
    assert.equal(f.code, 1); assert.match(f.out, /FAIL outcome/);
    const h = await run(["--resolution-file", rf, "--history"]);
    assert.equal(h.code, 3); assert.match(h.out, /M2/);
    assert.equal((await run([])).code, 2);
    assert.equal((await run(["stray"])).code, 2);
    assert.equal((await run(["--resolution-file", path.join(dir, "missing.json")])).code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
