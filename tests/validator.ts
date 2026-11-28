/**
 * Starts a private solana-test-validator for the localnet tests: no --url, no cloning, no network.
 * The program .so is loaded with --bpf-program and every PriceUpdateV2 account is preloaded with
 * --account. The validator runs in its own process group; stop() signals exactly that recorded
 * process group id and nothing else.
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

export interface PreloadedAccount { address: PublicKey; owner: string; data: Buffer; lamports?: number }
export interface Localnet { conn: Connection; payer: Keypair; stop: () => Promise<void>; dir: string }

/** True if nothing is listening on (and nothing prevents binding) this TCP port. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "0.0.0.0", () => srv.close(() => resolve(true)));
  });
}

/** Find a base port such that rpc (base), websocket (base+1), faucet (base+2), gossip (base+3) and a 40-port dynamic range (base+10..base+49) are all free. */
async function findBasePort(): Promise<number> {
  const fixed = process.env.PR_RPC_PORT ? Number(process.env.PR_RPC_PORT) : undefined;
  for (let i = 0; i < 40; i++) {
    const base = fixed ?? 30000 + Math.floor(Math.random() * 2000) * 10;
    let ok = true;
    for (const off of [0, 1, 2, 3, ...Array.from({ length: 40 }, (_, k) => 10 + k)]) if (!(await portFree(base + off))) { ok = false; break; }
    if (ok) return base;
    if (fixed) break;
  }
  throw new Error("no free port range for the local validator (set PR_RPC_PORT to a free base port)");
}

export async function startLocalnet(programId: PublicKey, soPath: string, accounts: PreloadedAccount[]): Promise<Localnet> {
  if (!fs.existsSync(soPath)) throw new Error(`${soPath} missing: run npm run build:program first`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pyth-resolver-localnet-"));
  const RPC_PORT = await findBasePort();
  const payer = Keypair.generate(); // throwaway, never written into the repo
  const payerFile = path.join(dir, "payer.json");
  fs.writeFileSync(payerFile, JSON.stringify(Array.from(payer.secretKey)), { mode: 0o600 });
  const args = [
    "--reset", "--quiet", "--ledger", path.join(dir, "ledger"),
    "--mint", payer.publicKey.toBase58(),
    "--bpf-program", programId.toBase58(), soPath,
    "--rpc-port", String(RPC_PORT), "--faucet-port", String(RPC_PORT + 2),
    "--gossip-port", String(RPC_PORT + 3), "--dynamic-port-range", `${RPC_PORT + 10}-${RPC_PORT + 49}`,
  ];
  for (const a of accounts) {
    const f = path.join(dir, `${a.address.toBase58()}.json`);
    fs.writeFileSync(f, JSON.stringify({
      pubkey: a.address.toBase58(),
      account: { lamports: a.lamports ?? 1_000_000_000, data: [a.data.toString("base64"), "base64"], owner: a.owner, executable: false, rentEpoch: 0, space: a.data.length },
    }));
    args.push("--account", a.address.toBase58(), f);
  }
  const log = fs.openSync(path.join(dir, "validator.log"), "w");
  const child: ChildProcess = spawn("solana-test-validator", args, { detached: true, stdio: ["ignore", log, log] });
  const pgid = child.pid!;
  fs.writeFileSync(path.join(dir, "validator.pgid"), String(pgid));
  let exited = false;
  child.on("exit", () => { exited = true; });

  const stop = async () => {
    if (!exited) {
      try { process.kill(-pgid, "SIGTERM"); } catch { /* already gone */ }
      for (let i = 0; i < 50 && !exited; i++) await new Promise((r) => setTimeout(r, 100));
      if (!exited) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ } }
    }
    // Remove this run's temp dir (ledger, throwaway payer) unless asked to keep it for debugging.
    if (exited && !process.env.PR_KEEP_LEDGER) fs.rmSync(dir, { recursive: true, force: true });
  };

  const conn = new Connection(`http://127.0.0.1:${RPC_PORT}`, "confirmed");
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (exited) throw new Error(`validator exited early; see ${path.join(dir, "validator.log")}`);
    try {
      const bal = await conn.getBalance(payer.publicKey);
      const prog = await conn.getAccountInfo(programId);
      if (bal > 0 && prog?.executable) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) { await stop(); throw new Error("validator did not start within 90 s"); }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { conn, payer, stop, dir };
}
