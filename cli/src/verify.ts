/**
 * Independent re-check of a `Resolution` account.
 *
 * M1 (implemented, a skeleton): the evidence snapshot is on-chain in the Resolution account, so
 * the verifier needs no Hermes call. It re-runs the market's policy on the stored evidence at
 * `resolve_ts` with the same rules as the program, recomputes the outcome and the boundary flag,
 * and compares them with what the program recorded. If the price account named in the evidence is
 * also supplied, it is cross-checked as INFO only: a push-feed account is overwritten by newer
 * updates, so a difference there is expected and is not a failure.
 *
 * Not checked in M1 (planned for M2): that the settlement transaction referenced the price
 * account, and a comparison with Pyth's own price history. `checkAgainstPythHistory` throws until
 * then. The evidence does not record the verification level; the program refuses anything but
 * Full, and the verifier assumes it.
 */
import { decodePriceUpdateV2, PYTH_RECEIVERS } from "./price-update";
import { decodeResolution, OUTCOME, STATUS, type Resolution } from "./resolution";
import { evaluate, POLICY, RuleRejection, type Outcome } from "./rules";

export interface AccountInput { address?: string; owner: string; data: Uint8Array }
export interface Check { name: string; ok: boolean; detail: string; info?: boolean }
export interface VerifyReport { ok: boolean; resolution: Resolution; recomputed?: Outcome; checks: Check[] }

const outcomeCode = (o: Outcome) => (o === "Yes" ? OUTCOME.Yes : OUTCOME.No);

export function verifyResolution(resolutionData: Uint8Array, price?: AccountInput): VerifyReport {
  const r = decodeResolution(resolutionData);
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, info = false) => checks.push({ name, ok, detail, info });
  const ev = r.evidence;

  add("version", r.version === 1, `layout version ${r.version}`);
  add("status", r.status === STATUS.Resolved, r.status === STATUS.Resolved ? "resolved" : `status ${r.status} (not resolved)`);
  let recomputed: Outcome | undefined;
  if (r.status === STATUS.Resolved) {
    try {
      const e = evaluate(
        r.params,
        { feedId: r.params.feedId, price: ev.price, conf: ev.conf, exponent: ev.exponent, publishTime: ev.publishTime, prevPublishTime: ev.prevPublishTime, fullyVerified: true },
        ev.resolveTs,
      );
      recomputed = e.outcome;
      add("rules", true, `evidence passes every ${r.params.policy === POLICY.Strict ? "strict-boundary" : "bounded-lag"} check at resolve_ts=${ev.resolveTs}`);
      add("outcome", outcomeCode(e.outcome) === r.outcome, `recomputed ${e.outcome}, recorded ${r.outcome}`);
      add("boundary-flag", e.boundary === ev.boundary, `recomputed ${e.boundary}, recorded ${ev.boundary}`);
    } catch (e) {
      if (!(e instanceof RuleRejection)) throw e;
      add("rules", false, `stored evidence fails ${e.reason} at resolve_ts=${ev.resolveTs}`);
    }
  }

  if (price) {
    if (price.address !== undefined) {
      add("price-account", price.address === ev.priceAccount.toBase58(), `evidence names ${ev.priceAccount.toBase58()}, given ${price.address}`);
    }
    add("owner", (PYTH_RECEIVERS as readonly string[]).includes(price.owner), `price account owner ${price.owner}`);
    try {
      const p = decodePriceUpdateV2(price.data);
      const same = p.price === ev.price && p.conf === ev.conf && p.exponent === ev.exponent && p.publishTime === ev.publishTime && p.prevPublishTime === ev.prevPublishTime;
      add("price-account-now", true,
        same ? "price account still holds the settling update" : "price account now holds a different update (expected for a push feed; the evidence is the on-chain copy)", true);
    } catch (e) {
      add("price-account-now", true, `price account not decodable now: ${(e as Error).message}`, true);
    }
  }
  return { ok: checks.every((c) => c.ok || c.info), resolution: r, recomputed, checks };
}

export class NotImplementedYet extends Error {
  constructor(what: string) { super(`${what} is planned for milestone M2 and is not implemented yet`); this.name = "NotImplementedYet"; }
}

/** M2: compare a Resolution with Pyth's price history for its feed and publish time. */
export async function checkAgainstPythHistory(_r: Resolution): Promise<never> {
  throw new NotImplementedYet("checking against Pyth price history");
}
