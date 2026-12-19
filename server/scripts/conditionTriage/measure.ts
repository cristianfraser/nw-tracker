/**
 * The measured effect of a data fix (docs/condition-triage-plan.md §4.7): the payloads a fix can move,
 * built by the server's own GET builders on a copy without the option and on a copy with it applied,
 * and the fields that differ. A short fixed list, in the home currency: for a movement option each
 * account an action names (its detail bundle), the dashboard bundle and the daily net-worth window;
 * for an option of facts the DJ 1929 of each año tributario an action unblocks. The builders run
 * in the database child (`child.ts`, mode `payloads`); `payloadDifferences` is pure.
 */
import type { TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { isFactAction } from "nw-tracker-contracts/triageActions";

/** One endpoint's payload, keyed by the request a client would make. */
export type MeasuredPayloads = Record<string, unknown>;

/** At most this many differing fields are reported (§4.7: a short list «what moves»). */
export const MEASURED_FIELDS_MAX = 200;

/** Days of the daily net-worth window measured. */
const OVERVIEW_DAYS = 60;

/** The accounts an option's actions write to: each action's own and its counterpart. */
function accountsOf(option: TriageOption): number[] {
  const ids = new Set<number>();
  for (const a of option.actions) {
    if (isFactAction(a)) continue;
    ids.add(a.account_id);
    const counterpart = a.body.counterpart_account_id;
    if (typeof counterpart === "number") ids.add(counterpart);
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * The payloads on the database the child opened, after writing the option's actions when `apply`
 * (the copy is thrown away afterwards). Runs only in the child: it imports the database.
 */
export async function buildMeasuredPayloads(option: TriageOption, apply: boolean): Promise<MeasuredPayloads> {
  if (option.actions.length > 0 && option.actions.every(isFactAction)) return buildFactPayloads(option, apply);
  const { HOME_CURRENCY } = await import("nw-tracker-contracts/dto/apiConstants");
  const { createMovementForAccount } = await import("../../src/movementCreate.js");
  const { clearAggregationCache } = await import("../../src/cacheRegistry.js");
  const { buildAccountDetailBundle } = await import("../../src/accountDetailBundle.js");
  const { buildDashboardPageBundle } = await import("../../src/dashboardPageBundle.js");
  const { getDashboardOverviewDaily } = await import("../../src/dashboardOverviewDaily.js");
  if (apply) {
    for (const a of option.actions) {
      if (isFactAction(a)) throw new Error("a movement option holds a fact action");
      const out = createMovementForAccount(a.account_id, a.body);
      if (!out.ok) throw new Error(`the option's action on account ${a.account_id} was refused: ${out.error}`);
    }
  }
  clearAggregationCache();
  const unit = HOME_CURRENCY;
  const out: MeasuredPayloads = {};
  for (const id of accountsOf(option)) {
    out[`/api/accounts/${id}/detail-bundle?unit=${unit}`] = await buildAccountDetailBundle(id, unit, "monthly");
  }
  out[`/api/dashboard/page-bundle?unit=${unit}`] = await buildDashboardPageBundle(unit);
  out[`/api/dashboard/overview-daily?unit=${unit}&days=${OVERVIEW_DAYS}`] = getDashboardOverviewDaily(unit, OVERVIEW_DAYS);
  // Through JSON, as a client reads them (dates as text, no undefined).
  return JSON.parse(JSON.stringify(out)) as MeasuredPayloads; // json-ok: our own payloads, serialized and read back to their wire form
}

/** An option of facts: the DJ 1929 payload of each año tributario its actions name, as the page requests it. */
async function buildFactPayloads(option: TriageOption, apply: boolean): Promise<MeasuredPayloads> {
  const { writeFactAction } = await import("../../src/conditionTriage/factActions.js");
  const { clearAggregationCache } = await import("../../src/cacheRegistry.js");
  const { buildDj1929 } = await import("../../src/dj1929/build.js");
  const { buildF22Draft } = await import("../../src/f22/draft.js");
  const { chileWallClockNow } = await import("../../src/chileDate.js");
  const years = new Set<number>();
  for (const a of option.actions) {
    if (!isFactAction(a)) throw new Error("an option of facts holds a movement action");
    years.add(a.tax_year);
    if (apply) {
      const out = writeFactAction(a);
      if (!out.ok) throw new Error(`the option's fact action was refused: ${out.refusal.message}`);
    }
  }
  clearAggregationCache();
  const today = chileWallClockNow().ymd;
  const out: MeasuredPayloads = {};
  for (const y of [...years].sort((a, b) => a - b)) out[`/api/tax-return/dj1929?tax_year=${y}`] = buildDj1929(buildF22Draft(y, today), today);
  return JSON.parse(JSON.stringify(out)) as MeasuredPayloads; // json-ok: our own payloads, serialized and read back to their wire form
}

export type MeasuredField = { endpoint: string; path: string; before: unknown; after: unknown };

/** Fields whose value is the moment a payload was built: they differ between any two builds. */
const BUILD_TIME_KEY = /^(generated_at|built_at|computed_at|as_of_ts|server_time|now)$/;

/**
 * The fields that differ between two sets of payloads, endpoint by endpoint, as JSON paths
 * (`rows[3].value`), leaves only, in document order. At most `max` in all, shared among the
 * endpoints (each at most its share, so one endpoint's long series cannot hide the others). A field
 * present on one side only is a difference with `null` on the other. Pure.
 */
export function payloadDifferences(before: MeasuredPayloads, after: MeasuredPayloads, max = MEASURED_FIELDS_MAX): MeasuredField[] {
  const endpoints = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const share = Math.max(1, Math.floor(max / Math.max(1, endpoints.length)));
  const out: MeasuredField[] = [];
  for (const endpoint of endpoints) {
    const found: MeasuredField[] = [];
    const walk = (path: string, a: unknown, b: unknown): void => {
      if (found.length >= share) return;
      const container = (v: unknown) => typeof v === "object" && v != null;
      if (container(a) && container(b) && Array.isArray(a) === Array.isArray(b)) {
        const keys = Array.isArray(a)
          ? Array.from({ length: Math.max(a.length, (b as unknown[]).length) }, (_v, i) => String(i))
          : [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])];
        for (const k of keys) {
          if (!Array.isArray(a) && BUILD_TIME_KEY.test(k)) continue;
          walk(Array.isArray(a) ? `${path}[${k}]` : path === "" ? k : `${path}.${k}`, (a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]);
        }
        return;
      }
      if (JSON.stringify(a) === JSON.stringify(b)) return;
      found.push({ endpoint: endpoint.slice(0, 200), path: (path === "" ? "$" : path).slice(0, 500), before: a ?? null, after: b ?? null });
    };
    walk("", before[endpoint], after[endpoint]);
    out.push(...found);
  }
  return out.slice(0, max);
}
