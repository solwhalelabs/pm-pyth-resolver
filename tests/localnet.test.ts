// Localnet integration tests for pyth_resolver. No network: a private solana-test-validator is
// started with the built program and preloaded PriceUpdateV2 accounts (synthetic ones plus one
// real account captured from devnet and posted by the Pyth receiver).
//   npm run build:program && npm run test:localnet
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { startLocalnet, type Localnet, type PreloadedAccount } from "./validator";
import { createMarketIx, ERR, POLICY_BOUNDED_LAG, POLICY_STRICT, PROGRAM_ID, resolveIx, send, type MarketArgs } from "./client";
import { encodePriceUpdateV2, FEED_IDS, PYTH_RECEIVER_CORE, PYTH_RECEIVER_CORE_COMPATIBLE, decodePriceUpdateV2 } from "../cli/src/price-update";
import { decodeResolution, OUTCOME, RESOLUTION_LEN, STATUS } from "../cli/src/resolution";
import { verifyResolution } from "../cli/src/verify";
import { run as verifyCli } from "../cli/pyth-resolve-verify";

const SO = path.join(__dirname, "..", "target", "deploy", "pyth_resolver.so");
const SNAPSHOT = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "pyth-sol-usd-devnet.json"), "utf8"));
const SNAP_DATA = Buffer.from(SNAPSHOT.account.data[0], "base64");
const SNAP = decodePriceUpdateV2(SNAP_DATA);

const T0 = Math.floor(Date.now() / 1000);
const E = BigInt(T0 - 3600); // expiry of the "already expired" markets
const SOL = FEED_IDS.SOL_USD;

/** An update that crosses the expiry: prev just before, publish just after. */
const good = { feedId: SOL, price: 150_00000000n, conf: 5_000_000n, exponent: -8, publishTime: E + 2n, prevPublishTime: E - 1n, postedSlot: 4242n };
const accts: Record<string, { key: PublicKey; owner: string; data: Buffer }> = {};
const mk = (name: string, owner: string, over: Partial<Parameters<typeof encodePriceUpdateV2>[0]> = {}) => {
  accts[name] = { key: Keypair.generate().publicKey, owner, data: encodePriceUpdateV2({ ...good, ...over }) };
};
mk("above", PYTH_RECEIVER_CORE);
mk("above2", PYTH_RECEIVER_CORE, { price: 151_00000000n });
mk("below", PYTH_RECEIVER_CORE, { price: 90_00000000n });
mk("equal", PYTH_RECEIVER_CORE, { price: 100_00000000n });
mk("compat", PYTH_RECEIVER_CORE_COMPATIBLE);
mk("wrongOwnerSystem", "11111111111111111111111111111111");
mk("wrongOwnerForged", Keypair.generate().publicKey.toBase58());
mk("btc", PYTH_RECEIVER_CORE, { feedId: FEED_IDS.BTC_USD });
mk("edgeAtExpiry", PYTH_RECEIVER_CORE, { publishTime: E, prevPublishTime: E - 1n });
mk("publishBefore", PYTH_RECEIVER_CORE, { publishTime: E - 1n, prevPublishTime: E - 2n });
mk("laterUpdate", PYTH_RECEIVER_CORE, { publishTime: E + 40n, prevPublishTime: E + 39n }); // missed window
mk("prevEqExpiry", PYTH_RECEIVER_CORE, { publishTime: E + 1n, prevPublishTime: E });
mk("prevEqPublish", PYTH_RECEIVER_CORE, { publishTime: E + 5n, prevPublishTime: E + 5n });
mk("lagEdge", PYTH_RECEIVER_CORE, { publishTime: E + 60n, prevPublishTime: E + 59n });
mk("beyondLag", PYTH_RECEIVER_CORE, { publishTime: E + 61n, prevPublishTime: E + 60n });
mk("future", PYTH_RECEIVER_CORE, { publishTime: BigInt(T0 + 86_400), prevPublishTime: BigInt(T0 + 86_399) });
mk("lowConf", PYTH_RECEIVER_CORE, { conf: 1_50000001n }); // just over 1%
mk("confEdge", PYTH_RECEIVER_CORE, { conf: 1_50000000n }); // exactly 1%
mk("partial", PYTH_RECEIVER_CORE, { partial: true });
mk("zero", PYTH_RECEIVER_CORE, { price: 0n });
mk("negative", PYTH_RECEIVER_CORE, { price: -150_00000000n });
mk("badExpo", PYTH_RECEIVER_CORE, { exponent: 3 });
mk("notPrice", PYTH_RECEIVER_CORE);
accts.notPrice.data[0] ^= 0xff;
const snapKey = new PublicKey(SNAPSHOT.pubkey);

let L: Localnet;
let nextId = 1n;
const market = (over: Partial<MarketArgs> = {}): MarketArgs => ({
  feedId: SOL, strike: 100n, strikeExpo: 0, comparison: 0, expiryTs: E,
  policy: POLICY_STRICT, maxLagSecs: 0, maxConfBps: 100, ...over,
});
const lagMarket = (over: Partial<MarketArgs> = {}) => market({ policy: POLICY_BOUNDED_LAG, maxLagSecs: 60, ...over });
async function newMarket(over: Partial<MarketArgs> = {}): Promise<PublicKey> {
  const { ix, resolution } = createMarketIx(L.payer.publicKey, nextId++, market(over));
  const r = await send(L.conn, ix, [L.payer]);
  assert.equal(r.err, null, `create_market failed: ${JSON.stringify(r.raw)}`);
  return resolution;
}
const resolveWith = (res: PublicKey, price: PublicKey, signer = L.payer) => send(L.conn, resolveIx(res, price, signer.publicKey), [signer]);
const readRaw = async (res: PublicKey) => (await L.conn.getAccountInfo(res))!.data;
const read = async (res: PublicKey) => decodeResolution(await readRaw(res));
const key = (n: string | PublicKey) => (n instanceof PublicKey ? n : accts[n].key);
async function expectReject(name: string | PublicKey, code: number, over: Partial<MarketArgs> = {}) {
  const res = await newMarket(over);
  const r = await resolveWith(res, key(name));
  assert.equal(r.err, code, `expected error ${code}, got ${JSON.stringify(r.raw)}`);
  const after = await read(res);
  assert.equal(after.status, STATUS.Pending, "a rejected attempt must leave the market pending");
  assert.equal(after.outcome, OUTCOME.None);
  assert.equal(after.evidence.price, 0n, "a rejected attempt must not write evidence");
  return res;
}

before(async () => {
  const pre: PreloadedAccount[] = Object.values(accts).map((a) => ({ address: a.key, owner: a.owner, data: a.data }));
  pre.push({ address: snapKey, owner: SNAPSHOT.account.owner, data: SNAP_DATA });
  L = await startLocalnet(PROGRAM_ID, SO, pre);
});
after(async () => { await L?.stop(); });

test("program is deployed on the private validator and the validator clock is past the test expiry", async () => {
  const info = await L.conn.getAccountInfo(PROGRAM_ID);
  assert.ok(info?.executable);
  const t = await L.conn.getBlockTime(await L.conn.getSlot());
  assert.ok(t !== null && BigInt(t) > E + 61n, `cluster time ${t}`);
});

test("create_market (strict) stores the parameters in a pending 237-byte Resolution", async () => {
  const res = await newMarket({ strike: 12345n, strikeExpo: -2, maxConfBps: 250 });
  const raw = await readRaw(res);
  assert.equal(raw.length, RESOLUTION_LEN);
  const r = decodeResolution(raw);
  assert.equal(r.version, 1);
  assert.equal(r.status, STATUS.Pending);
  assert.equal(r.outcome, OUTCOME.None);
  assert.equal(r.host.toBase58(), L.payer.publicKey.toBase58());
  assert.equal(r.params.feedId, SOL);
  assert.equal(r.params.strike, 12345n);
  assert.equal(r.params.strikeExpo, -2);
  assert.equal(r.params.comparison, 0);
  assert.equal(r.params.expiryTs, E);
  assert.equal(r.params.policy, POLICY_STRICT);
  assert.equal(r.params.maxLagSecs, 0);
  assert.equal(r.params.maxConfBps, 250);
});

test("create_market (bounded lag) is an explicit per-market opt-in and stores max_lag_secs", async () => {
  const r = await read(await newMarket(lagMarket({ maxLagSecs: 90 })));
  assert.equal(r.params.policy, POLICY_BOUNDED_LAG);
  assert.equal(r.params.maxLagSecs, 90);
});

test("create_market rejects invalid parameters and a reused market id", async () => {
  const bads: Partial<MarketArgs>[] = [
    { strike: 0n }, { maxConfBps: 0 }, { maxConfBps: 10_001 }, { strikeExpo: 1 }, { feedId: "00".repeat(32) },
    { comparison: 1 }, { policy: 2 }, { policy: POLICY_STRICT, maxLagSecs: 5 }, { policy: POLICY_BOUNDED_LAG, maxLagSecs: 0 }, { expiryTs: 0n },
  ];
  for (const bad of bads) {
    const { ix } = createMarketIx(L.payer.publicKey, nextId++, market(bad));
    assert.equal((await send(L.conn, ix, [L.payer])).err, ERR.InvalidParams, JSON.stringify(bad, (_, v) => typeof v === "bigint" ? String(v) : v));
  }
  const id = nextId++;
  assert.equal((await send(L.conn, createMarketIx(L.payer.publicKey, id, market()).ix, [L.payer])).err, null);
  const again = await send(L.conn, createMarketIx(L.payer.publicKey, id, market({ strike: 1n })).ix, [L.payer]);
  assert.notEqual(again.err, null, "re-creating the same market id must fail");
});

test("a different host gets a different Resolution PDA for the same market id", async () => {
  const other = Keypair.generate();
  assert.equal((await send(L.conn, SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: other.publicKey, lamports: 100_000_000 }), [L.payer])).err, null);
  const id = nextId++;
  const a = createMarketIx(L.payer.publicKey, id, market());
  const b = createMarketIx(other.publicKey, id, market());
  assert.notEqual(a.resolution.toBase58(), b.resolution.toBase58());
  assert.equal((await send(L.conn, a.ix, [L.payer])).err, null);
  assert.equal((await send(L.conn, b.ix, [other])).err, null);
});

test("happy path: YES, resolved by a non-host signer, with the full evidence snapshot; verifier PASSes over RPC", async () => {
  const res = await newMarket();
  const other = Keypair.generate(); // resolution is permissionless: any signer may resolve
  assert.equal((await send(L.conn, SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: other.publicKey, lamports: 100_000_000 }), [L.payer])).err, null);
  const r = await resolveWith(res, accts.above.key, other);
  assert.equal(r.err, null, JSON.stringify(r.raw));
  const s = await read(res);
  assert.equal(s.status, STATUS.Resolved);
  assert.equal(s.outcome, OUTCOME.Yes);
  const ev = s.evidence;
  assert.equal(ev.price, good.price);
  assert.equal(ev.conf, good.conf);
  assert.equal(ev.exponent, -8);
  assert.equal(ev.publishTime, good.publishTime);
  assert.equal(ev.prevPublishTime, good.prevPublishTime);
  assert.equal(ev.postedSlot, good.postedSlot);
  assert.equal(ev.priceAccount.toBase58(), accts.above.key.toBase58());
  assert.equal(ev.boundary, true);
  assert.equal(ev.resolver.toBase58(), other.publicKey.toBase58());
  assert.ok(ev.resolveSlot > 0n && ev.resolveTs >= E);

  const v = await verifyCli(["--rpc", L.conn.rpcEndpoint, "--resolution", res.toBase58()]);
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /RESULT: PASS/);
});

test("happy path: NO below the strike; exactly at the strike is NO (a tie resolves NO)", async () => {
  const a = await newMarket();
  assert.equal((await resolveWith(a, accts.below.key)).err, null);
  assert.equal((await read(a)).outcome, OUTCOME.No);
  const b = await newMarket();
  assert.equal((await resolveWith(b, accts.equal.key)).err, null);
  assert.equal((await read(b)).outcome, OUTCOME.No);
});

test("K3: a real PriceUpdateV2 captured from devnet (posted by the Pyth receiver) resolves strictly, YES and NO", async () => {
  // The snapshot crosses its own publish time: prev_publish_time < publish_time = expiry.
  assert.ok(SNAP.prevPublishTime < SNAP.publishTime);
  const priceNum = Number(SNAP.price) * 10 ** SNAP.exponent; // about 70.77
  const base = { expiryTs: SNAP.publishTime, maxConfBps: 100 };
  const up = await newMarket({ ...base, strike: BigInt(Math.floor(priceNum)), strikeExpo: 0 });
  assert.equal((await resolveWith(up, snapKey)).err, null);
  const upR = await read(up);
  assert.equal(upR.outcome, OUTCOME.Yes);
  assert.equal(upR.evidence.price, SNAP.price);
  assert.equal(upR.evidence.prevPublishTime, SNAP.prevPublishTime);
  assert.equal(upR.evidence.postedSlot, SNAP.postedSlot);
  assert.equal(upR.evidence.boundary, true);
  const down = await newMarket({ ...base, strike: BigInt(Math.ceil(priceNum)), strikeExpo: 0 });
  assert.equal((await resolveWith(down, snapKey)).err, null);
  assert.equal((await read(down)).outcome, OUTCOME.No);
  const v = await verifyCli(["--rpc", L.conn.rpcEndpoint, "--resolution", up.toBase58()]);
  assert.equal(v.code, 0, v.out);
});

test("decision: PriceUpdateV2 owned by the Pyth Core Compatible receiver is accepted", async () => {
  const res = await newMarket();
  assert.equal((await resolveWith(res, accts.compat.key)).err, null);
  assert.equal((await read(res)).outcome, OUTCOME.Yes);
});

test("boundaries: publish_time exactly at expiry and conf exactly at the limit are accepted", async () => {
  for (const k of ["edgeAtExpiry", "confEdge"] as const) {
    const res = await newMarket();
    assert.equal((await resolveWith(res, accts[k].key)).err, null, k);
  }
});

test("rejects resolving before expiry", async () => {
  await expectReject("above", ERR.TooEarly, { expiryTs: BigInt(T0 + 86_400) });
});

test("rejects double resolution and keeps the first outcome and evidence", async () => {
  const res = await newMarket();
  assert.equal((await resolveWith(res, accts.above.key)).err, null);
  const first = await read(res);
  assert.equal((await resolveWith(res, accts.below.key)).err, ERR.AlreadyResolved);
  assert.equal((await resolveWith(res, accts.above2.key)).err, ERR.AlreadyResolved);
  const s = await read(res);
  assert.equal(s.outcome, OUTCOME.Yes);
  assert.equal(s.evidence.price, first.evidence.price);
  assert.equal(s.evidence.resolveSlot, first.evidence.resolveSlot);
  assert.equal(s.evidence.priceAccount.toBase58(), accts.above.key.toBase58());
});

test("rejects a price account with the wrong owner (system-owned, and correct bytes under a forged program)", async () => {
  await expectReject("wrongOwnerSystem", ERR.WrongOwner);
  await expectReject("wrongOwnerForged", ERR.WrongOwner);
});

test("rejects an account that is not a PriceUpdateV2 (and a program account)", async () => {
  await expectReject("notPrice", ERR.InvalidPriceAccount);
  await expectReject(PROGRAM_ID, ERR.WrongOwner);
});

test("rejects a partially verified price update", async () => {
  await expectReject("partial", ERR.PartialVerification);
});

test("rejects a wrong feed id (BTC/USD price for a SOL/USD market, and the real SOL snapshot for a BTC market)", async () => {
  await expectReject("btc", ERR.WrongFeedId);
  await expectReject(snapKey, ERR.WrongFeedId, { feedId: FEED_IDS.BTC_USD, expiryTs: SNAP.publishTime });
});

test("rejects a publish time before the expiry, under both policies", async () => {
  await expectReject("publishBefore", ERR.PublishBeforeExpiry);
  await expectReject("publishBefore", ERR.PublishBeforeExpiry, lagMarket());
});

test("rejects an update that is not the one crossing the expiry (strict): later update, prev == expiry, prev == publish", async () => {
  await expectReject("laterUpdate", ERR.NotBoundaryUpdate);
  await expectReject("prevEqExpiry", ERR.NotBoundaryUpdate);
  await expectReject("prevEqPublish", ERR.NotBoundaryUpdate);
});

test("missed window: strict rejects a later update; bounded lag accepts it within the window and records boundary = false", async () => {
  const strict = await expectReject("laterUpdate", ERR.NotBoundaryUpdate);
  const lag = await newMarket(lagMarket());
  assert.equal((await resolveWith(lag, accts.laterUpdate.key)).err, null);
  const s = await read(lag);
  assert.equal(s.outcome, OUTCOME.Yes);
  assert.equal(s.evidence.boundary, false, "the evidence must show the strict rule did not hold");
  assert.equal(s.evidence.prevPublishTime, E + 39n);
  // the strict market is still pending and unaffected
  assert.equal((await read(strict)).status, STATUS.Pending);
  // verifier passes a bounded-lag resolution that is honest about it
  const v = await verifyCli(["--rpc", L.conn.rpcEndpoint, "--resolution", lag.toBase58(), "--json"]);
  assert.equal(v.code, 0, v.out);
});

test("bounded lag: window edge accepted, one second beyond rejected, and a boundary update still records boundary = true", async () => {
  const edge = await newMarket(lagMarket());
  assert.equal((await resolveWith(edge, accts.lagEdge.key)).err, null);
  assert.equal((await read(edge)).evidence.boundary, false);
  await expectReject("beyondLag", ERR.PriceAfterWindow, lagMarket());
  const b = await newMarket(lagMarket());
  assert.equal((await resolveWith(b, accts.above.key)).err, null);
  assert.equal((await read(b)).evidence.boundary, true);
});

test("rejects a publish time later than the cluster clock, under both policies", async () => {
  await expectReject("future", ERR.FuturePrice);
  await expectReject("future", ERR.FuturePrice, lagMarket({ maxLagSecs: 4_000_000_000 }));
});

test("rejects low confidence (conf/price above max_conf_bps)", async () => {
  await expectReject("lowConf", ERR.LowConfidence);
});

test("rejects zero / negative prices and an out-of-range exponent", async () => {
  await expectReject("zero", ERR.NonPositivePrice);
  await expectReject("negative", ERR.NonPositivePrice);
  await expectReject("badExpo", ERR.BadExponent);
});

test("a rejected attempt does not burn the market: it can still be resolved with a valid update", async () => {
  const res = await expectReject("laterUpdate", ERR.NotBoundaryUpdate);
  assert.equal((await resolveWith(res, accts.below.key)).err, null);
  assert.equal((await read(res)).outcome, OUTCOME.No);
});

test("verifier FAILs a tampered copy of a real on-chain Resolution (flipped outcome, then altered evidence)", async () => {
  const res = await newMarket();
  assert.equal((await resolveWith(res, accts.above.key)).err, null);
  const raw = Buffer.from(await readRaw(res));
  assert.ok(verifyResolution(raw).ok);
  const flipped = Buffer.from(raw); flipped[111] = OUTCOME.No;
  assert.deepEqual(verifyResolution(flipped).checks.filter((c) => !c.ok).map((c) => c.name), ["outcome"]);
  const altered = Buffer.from(raw); altered.writeBigInt64LE(90_00000000n, 112); // price below the strike, outcome still YES
  assert.ok(verifyResolution(altered).checks.some((c) => c.name === "outcome" && !c.ok));
});
