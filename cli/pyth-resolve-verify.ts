#!/usr/bin/env -S npx tsx
/**
 * pyth-resolve-verify: re-check a pyth_resolver Resolution account from its on-chain evidence.
 *
 *   pyth-resolve-verify --resolution-file r.json [--price-file p.json] [--json]
 *   pyth-resolve-verify --rpc http://127.0.0.1:8899 --resolution <ADDRESS> [--json]
 *   pyth-resolve-verify ... --history     (M2, not implemented yet; exits 3)
 *
 * Files use the `solana account <ADDRESS> --output json` format. The price account is optional:
 * the evidence is already in the Resolution; if given (or fetched over RPC) it is cross-checked
 * as information only. Exit codes: 0 all checks pass, 1 a check failed, 2 usage or input error,
 * 3 not implemented yet.
 */
import fs from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { checkAgainstPythHistory, NotImplementedYet, verifyResolution, type AccountInput } from "./src/verify";
import { decodeResolution } from "./src/resolution";

export interface CliResult { code: number; out: string }

function readAccountFile(file: string): AccountInput {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const [b64, enc] = j.account.data;
  if (enc !== "base64") throw new Error(`${file}: expected base64 account data`);
  return { address: j.pubkey, owner: j.account.owner, data: Buffer.from(b64, "base64") };
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const a: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected argument ${k}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) a[k.slice(2)] = true;
    else { a[k.slice(2)] = next; i++; }
  }
  return a;
}

const USAGE = "usage: pyth-resolve-verify (--resolution-file R.json [--price-file P.json] | --rpc URL --resolution ADDRESS) [--history] [--json]";

export async function run(argv: string[]): Promise<CliResult> {
  let a: Record<string, string | true>;
  try { a = parseArgs(argv); } catch (e) { return { code: 2, out: `${(e as Error).message}\n${USAGE}` }; }
  if (a.help) return { code: 0, out: USAGE };
  let resolution: AccountInput;
  let price: AccountInput | undefined;
  try {
    if (typeof a["resolution-file"] === "string") {
      resolution = readAccountFile(a["resolution-file"]);
      if (typeof a["price-file"] === "string") price = readAccountFile(a["price-file"]);
    } else if (typeof a.rpc === "string" && typeof a.resolution === "string") {
      const conn = new Connection(a.rpc, "confirmed");
      const rKey = new PublicKey(a.resolution);
      const rInfo = await conn.getAccountInfo(rKey);
      if (!rInfo) return { code: 2, out: `resolution account ${a.resolution} not found` };
      resolution = { address: rKey.toBase58(), owner: rInfo.owner.toBase58(), data: rInfo.data };
      const priceKey = decodeResolution(rInfo.data).evidence.priceAccount;
      const pInfo = await conn.getAccountInfo(priceKey);
      if (pInfo) price = { address: priceKey.toBase58(), owner: pInfo.owner.toBase58(), data: pInfo.data };
    } else {
      return { code: 2, out: USAGE };
    }
  } catch (e) {
    return { code: 2, out: `input error: ${(e as Error).message}` };
  }

  let report;
  try { report = verifyResolution(resolution.data, price); } catch (e) { return { code: 2, out: `input error: ${(e as Error).message}` }; }
  if (a.history) {
    try { await checkAgainstPythHistory(report.resolution); } catch (e) {
      if (e instanceof NotImplementedYet) return { code: 3, out: e.message };
      throw e;
    }
  }
  const out = a.json
    ? JSON.stringify({ ok: report.ok, recomputed: report.recomputed ?? null, checks: report.checks }, null, 2)
    : [...report.checks.map((c) => `${c.info ? "INFO" : c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`), report.ok ? "RESULT: PASS" : "RESULT: FAIL"].join("\n");
  return { code: report.ok ? 0 : 1, out };
}

if (require.main === module) {
  run(process.argv.slice(2)).then((r) => { console.log(r.out); process.exit(r.code); }, (e) => { console.error(e); process.exit(2); });
}
