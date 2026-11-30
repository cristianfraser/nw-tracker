/**
 * Report-only parity harness of the card billing frame (docs/card-billing-frame-plan.md, wave 0):
 * writes every card payload the app builds for one database, one JSON file per payload, so two
 * captures taken before and after a change compare with `diff -r` (or `--diff` below).
 *
 *   npx tsx scripts/capture-card-payloads.ts --db=<absolute path to a COPY> --out=<dir> [--now=<ISO instant>] [--stacks]
 *   npx tsx scripts/capture-card-payloads.ts --diff <dirA> <dirB> [--renames=<json file>]
 *
 * Captured (each in CLP, USD and EUR where the builder takes a unit): per card master (every
 * `credit_card_master|…` account, superseded ones included) the account detail bundle (monthly and
 * daily), the card ledger payload, the billing-detail cache rows, the glance, the owed per currency
 * today, the bank cupo status, the daily series (whole history, with the card's historial block),
 * the financing cost by date and the expense lines of each facturación; per credit-card liability
 * group (the Pasivos root and every `credit_card` liability group) the merged ledger, the lanes and
 * the daily series, each per unit; the Liabilities glance, the home page bundle and its `upcoming_payments` (built
 * on its own), the Gastos payloads (spent over 1y and total, summary), the flows overview (split and
 * total), the latest movements (100); dumps of `cc_owed_anchors`, `cc_billing_month_metrics` and the card
 * masters' `valuations` (taken before any payload is built; again under `tables-after/` if building
 * changed them); per card master the checks of `verify-cc-billed-cuotas.ts` and the statement-side
 * inputs of the financing identity (`verify/`); then the derived writers of the card-line write
 * funnel re-run for every card master (`recomputeCcBillingMonthBalances`,
 * `upsertCreditCardValuationsFromLedger`, a pure recompute) and the three tables dumped again under
 * `tables-rewritten/`; last, the bank cupo recheck of every issuer with a capture (it writes its
 * verdicts, so it runs after everything else). A builder that throws is captured as `{ "error": … }` and
 * listed at the end (`--stacks` also prints each error's stack); the run goes on.
 *
 * `--db` is required and must be a COPY: importing `db.ts` applies pending migrations to the file it
 * opens, and the bank cupo recheck writes. `server/data/nw-tracker.db`, `nw-tracker.test.db` (by real path or inode) and any `nw-tracker.db` / `nw-tracker.test*.db` name are refused; `--out` inside the repository is refused. Background work
 * is off (`BACKGROUND_JOBS_ENABLED=0`) and `fetch` throws, so nothing reaches the network.
 *
 * `--now` freezes the clock at that instant for the whole run (`Date` and `Date.now()` answer it;
 * timers are untouched): «today», the live-quote session gates and the open facturación all read
 * it, so two runs on two fresh copies of one database with the same `--now` are byte-identical.
 * Without it the real clock is used.
 *
 * Keys are written sorted (array order kept), 2-space indent, `Map`s as sorted objects.
 *
 * `--diff`: lists the payload files that differ between two capture directories and, per file, the
 * first differing JSON paths. `--renames=<file>` is a flat JSON object `{ "<old key>": "<new key>" }`
 * applied to every object key of dirA before comparing, so a later wave that renames DTO keys can
 * still compare against an older baseline. Exit code 1 when anything differs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

// ── Canonical JSON ────────────────────────────────────────────────────────────────────────────

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([k, v]) => [String(k), canonical(v)] as const);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries);
  }
  if (value instanceof Set) return [...value].map(canonical);
  if (value instanceof Date) return value.toISOString();
  if (value != null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort()
        .map((k) => [k, canonical(o[k])])
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return `${JSON.stringify(canonical(value), null, 2)}\n`;
}

// ── Diff mode ─────────────────────────────────────────────────────────────────────────────────

function listFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.name.endsWith(".json")) out.push(r);
  }
  return out;
}

function renameKeys(value: unknown, renames: Record<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => renameKeys(v, renames));
  if (value != null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const name = renames[k] ?? k;
      if (name in out) throw new Error(`--renames: «${k}» → «${name}» collides with a key already in the same object`);
      out[name] = renameKeys(v, renames);
    }
    return out;
  }
  return value;
}

function diffPaths(a: unknown, b: unknown, at: string, out: string[], max: number): void {
  if (out.length >= max) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${at || "$"}: array length ${a.length} → ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length) && out.length < max; i += 1) diffPaths(a[i], b[i], `${at}[${i}]`, out, max);
    return;
  }
  const isObj = (v: unknown) => v != null && typeof v === "object" && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(ao), ...Object.keys(bo)])].sort()) {
      if (out.length >= max) return;
      const p = `${at}.${k}`;
      if (!(k in bo)) out.push(`${p}: only in A`);
      else if (!(k in ao)) out.push(`${p}: only in B`);
      else diffPaths(ao[k], bo[k], p, out, max);
    }
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    const show = (v: unknown) => {
      const s = JSON.stringify(v) ?? "undefined";
      return s.length > 80 ? `${s.slice(0, 77)}...` : s;
    };
    out.push(`${at || "$"}: ${show(a)} → ${show(b)}`);
  }
}

function runDiff(): never {
  const i = argv.indexOf("--diff");
  const dirA = argv[i + 1];
  const dirB = argv[i + 2];
  if (!dirA || !dirB || dirA.startsWith("--") || dirB.startsWith("--")) throw new Error("--diff <dirA> <dirB> [--renames=<json file>]");
  const renamesFile = arg("renames");
  const renames = renamesFile ? (JSON.parse(fs.readFileSync(renamesFile, "utf8")) as Record<string, string>) : {};
  const filesA = new Set(listFiles(dirA));
  const filesB = new Set(listFiles(dirB));
  const all = [...new Set([...filesA, ...filesB])].sort();
  let differing = 0;
  const errorOf = (v: unknown): boolean => {
    if (v == null || typeof v !== "object" || Array.isArray(v)) return false;
    const keys = Object.keys(v as object);
    return keys.length === 1 && keys[0] === "error";
  };
  const errorsA: string[] = [];
  const errorsB: string[] = [];
  const errorsBoth: string[] = [];
  const newErrors: string[] = [];
  for (const f of all) {
    if (!filesB.has(f)) {
      console.log(`only in A: ${f}`);
      differing += 1;
      continue;
    }
    if (!filesA.has(f)) {
      console.log(`only in B: ${f}`);
      differing += 1;
      continue;
    }
    const rawA = JSON.parse(fs.readFileSync(path.join(dirA, f), "utf8"));
    const a = canonical(renameKeys(rawA, renames));
    const b = canonical(JSON.parse(fs.readFileSync(path.join(dirB, f), "utf8")));
    const errA = errorOf(rawA);
    const errB = errorOf(b);
    if (errA) errorsA.push(f);
    if (errB) errorsB.push(f);
    if (errA && errB) {
      errorsBoth.push(f);
      continue;
    }
    if (errB && !errA) newErrors.push(f);
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    differing += 1;
    const paths: string[] = [];
    diffPaths(a, b, "", paths, 10);
    console.log(`differs: ${f}`);
    for (const p of paths) console.log(`    ${p}`);
  }
  console.log(`${all.length} file(s) compared, ${differing} differ${Object.keys(renames).length > 0 ? ` (${Object.keys(renames).length} key rename(s) applied to A)` : ""}`);
  console.log(`${errorsA.length} error payload(s) in A, ${errorsB.length} in B`);
  for (const f of errorsA.filter((x) => !errorsBoth.includes(x))) console.log(`  error in A only: ${f}`);
  for (const f of newErrors) console.log(`  error in B only: ${f}`);
  if (errorsBoth.length > 0) {
    console.log("errored on both sides (not compared):");
    for (const f of errorsBoth) console.log(`  ${f}`);
  }
  process.exit(differing === 0 && newErrors.length === 0 ? 0 : 1);
}

if (argv.includes("--diff")) runDiff();

// ── Capture mode: guards, environment and clock before anything loads db.ts ────────────────────

const dbArg = arg("db");
if (!dbArg) throw new Error("--db=<absolute path to a COPY of a database> is required");
if (!fs.existsSync(dbArg)) throw new Error(`no database at ${path.resolve(dbArg)}`);
const dbFile = fs.realpathSync(dbArg);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(scriptDir, "../data");
const protectedDbs = ["nw-tracker.db", "nw-tracker.test.db"].map((n) => path.join(dataDir, n)).filter((f) => fs.existsSync(f));
const dbStat = fs.statSync(dbFile);
const dbBase = path.basename(dbFile);
if (
  protectedDbs.some((f) => fs.realpathSync(f) === dbFile || (fs.statSync(f).dev === dbStat.dev && fs.statSync(f).ino === dbStat.ino)) ||
  dbBase === "nw-tracker.db" ||
  /^nw-tracker\.test.*\.db$/.test(dbBase)
) {
  throw new Error(`${dbFile} is a real or test database: run on a copy`);
}
const outArg = arg("out");
if (!outArg) throw new Error("--out=<dir> is required");
const outDir = path.resolve(outArg);
// The captures hold personal data and the repository is public: never write inside the working tree.
const repoRoot = path.resolve(scriptDir, "../..");
{
  let probe = outDir;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const realOut = path.join(fs.realpathSync(probe), path.relative(probe, outDir));
  const rel = path.relative(fs.realpathSync(repoRoot), realOut);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error(`${outDir} is inside the repository working tree: write the capture elsewhere`);
}
if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) throw new Error(`${outDir} is not empty`);

process.env.NW_TRACKER_TEST_DB = dbFile;
process.env.BACKGROUND_JOBS_ENABLED = "0";

const nowArg = arg("now");
if (nowArg != null) {
  const instant = Date.parse(nowArg);
  if (!Number.isFinite(instant)) throw new Error(`--now=${nowArg}: not an ISO instant`);
  freezeClock(instant);
}

/**
 * Every `new Date()` and `Date.now()` answers `instant` from here on (what Vitest's
 * `vi.setSystemTime` does in tests); dates built from arguments, `Date.UTC` and `Date.parse` are
 * the real ones. Timers keep real time.
 */
function freezeClock(instant: number): void {
  const RealDate = Date;
  class FrozenDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(instant);
      else super(...(args as [string | number | Date]));
    }
    static override now(): number {
      return instant;
    }
    static [Symbol.hasInstance](v: unknown): boolean {
      return v instanceof RealDate;
    }
  }
  globalThis.Date = FrozenDate as DateConstructor;
}

globalThis.fetch = (async (input: unknown) => {
  throw new Error(`network disabled in capture-card-payloads (${String(input)})`);
}) as typeof fetch;

// ── Builders (loaded after the environment is set) ─────────────────────────────────────────────

const { db } = await import("../src/db.js");
const { chileCalendarTodayYmd } = await import("../src/chileDate.js");
const { cachedAccountDetailBundle } = await import("../src/accountDetailBundle.js");
const { creditCardInstallmentsResponse } = await import("../src/creditCardInstallments.js");
const { billingDetailCacheForAccount } = await import("../src/ccBillingDetailCache.js");
const { buildCcGlanceForAccount } = await import("../src/ccGlance.js");
const { ccOwedByCurrency } = await import("../src/ccOwedByCurrency.js");
const { ccFinancingCostByDateInUnit, ccSection3FinancingFrameByDate } = await import("../src/ccFinancingCostDaily.js");
const { accountDailySeriesResponse, groupDailySeriesResponse } = await import("../src/groupDailySeriesResponse.js");
const { cachedFlowsExpenseLinesList, cachedFlowsExpensesFinancingCandidates, cachedFlowsExpensesSummary } = await import("../src/flowsExpenseLineLists.js");
const { creditCardGroupLedgerResponse } = await import("../src/creditCardGroupLedger.js");
const { ccGroupLanesResponse } = await import("../src/ccGroupLanes.js");
const { buildLiabilitiesGlance, LIABILITIES_ROOT_SLUG } = await import("../src/liabilitiesGlance.js");
const { buildDashboardPageBundle } = await import("../src/dashboardPageBundle.js");
const { buildUpcomingPayments } = await import("../src/upcomingPayments.js");
const { cachedExpensesSpentPayload, parseSpentOptions } = await import("../src/flowsExpensesSpent.js");
const { buildFlowsOverviewPayload } = await import("../src/flowsOverview.js");
const { buildLatestMovements } = await import("../src/latestMovements.js");
const { bankCupoCaptureIssuers, judgeLatestBankCupoCapture, latestBankCupoForAccount } = await import("../src/ccBankCupoCheck.js");
const { recomputeCcBillingMonthBalances } = await import("../src/ccBillingMonthBalancesRecompute.js");
const { upsertCreditCardValuationsFromLedger } = await import("../src/ccCreditCardValuations.js");
const { ccBilledCuotasIdentity } = await import("./lib/ccBilledCuotasIdentity.js");
const { ccInstallmentInterestForAccount } = await import("../src/ccInstallmentInterest.js");

const UNITS = ["clp", "usd", "eur"] as const;
const errors: { file: string; error: string }[] = [];
let written = 0;

function write(rel: string, value: unknown): void {
  const file = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, canonicalJson(value));
  written += 1;
}

async function capture(rel: string, build: () => unknown): Promise<unknown> {
  try {
    const value = await build();
    write(rel, value);
    return value;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    errors.push({ file: rel, error });
    if (argv.includes("--stacks") && e instanceof Error) console.log(`${rel}:\n${e.stack}`);
    write(rel, { error });
    return undefined;
  }
}

function dumpTables(dir: string): string {
  const cardIds = `(SELECT id FROM accounts WHERE import_key LIKE 'credit_card_master|%')`;
  const tables: [string, string][] = [
    ["cc_owed_anchors", `SELECT * FROM cc_owed_anchors ORDER BY account_id, as_of_date, currency`],
    // The surrogate \`id\` is left out: a rewrite inserts the same rows under new ids.
    [
      "cc_billing_month_metrics",
      `SELECT account_id, billing_month, as_of_date, as_of_kind, metric, currency, amount FROM cc_billing_month_metrics
       ORDER BY account_id, billing_month, as_of_date, as_of_kind, metric, currency`,
    ],
    ["valuations", `SELECT * FROM valuations WHERE account_id IN ${cardIds} ORDER BY id`],
  ];
  let fingerprint = "";
  for (const [name, sql] of tables) {
    const rows = db.prepare(sql).all();
    const json = canonicalJson(rows);
    fingerprint += json;
    if (dir) {
      fs.mkdirSync(path.join(outDir, dir), { recursive: true });
      fs.writeFileSync(path.join(outDir, dir, `${name}.json`), json);
      written += 1;
    }
  }
  return fingerprint;
}

const started = performance.now();
fs.mkdirSync(outDir, { recursive: true });
const today = chileCalendarTodayYmd();
write("meta.json", { now: nowArg ?? null, today });

const tablesBefore = dumpTables("tables");

// Per card master.
const masters = db
  .prepare(
    `SELECT a.id AS account_id, a.name, g.slug AS bucket_slug, a.import_key
     FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
     WHERE a.import_key LIKE 'credit_card_master|%' ORDER BY a.id`
  )
  .all() as { account_id: number; name: string; bucket_slug: string; import_key: string | null }[];

for (const m of masters) {
  const id = m.account_id;
  const dir = `cards/${id}`;
  for (const unit of UNITS) {
    for (const granularity of ["monthly", "daily"] as const) {
      await capture(`${dir}/detail-bundle.${granularity}.${unit}.json`, () => cachedAccountDetailBundle(id, unit, granularity));
    }
  }
  const ledger = (await capture(`${dir}/installments.json`, () => creditCardInstallmentsResponse(id))) as
    | { billing_currency: string }
    | undefined;
  const billing = (await capture(`${dir}/billing-detail.json`, () => billingDetailCacheForAccount(id))) as
    | { facturaciones: { billing_month: string }[] }
    | undefined;
  await capture(`${dir}/glance.json`, () => {
    if (!ledger) throw new Error("no card ledger payload (installments.json failed)");
    return buildCcGlanceForAccount(id);
  });
  await capture(`${dir}/owed-by-currency.json`, () => ccOwedByCurrency(id, today));
  await capture(`${dir}/bank-cupo.json`, () => latestBankCupoForAccount(id));
  for (const unit of UNITS) {
    await capture(`${dir}/daily-series.${unit}.json`, () => accountDailySeriesResponse(m, unit, 0, false));
    await capture(`${dir}/financing-cost.${unit}.json`, () => ccFinancingCostByDateInUnit(id, unit));
  }
  const months = [...new Set((billing?.facturaciones ?? []).map((f) => f.billing_month))].sort();
  for (const month of months) {
    for (const unit of UNITS) {
      await capture(`${dir}/expense-lines/${month}.${unit}.json`, () =>
        cachedFlowsExpenseLinesList(unit, { kind: "facturacion", account_id: id, billing_month: month })
      );
    }
  }
}

// Per credit-card liability group.
const groupSlugs = [
  LIABILITIES_ROOT_SLUG,
  ...(db.prepare(`SELECT slug FROM liability_groups WHERE liability_kind = 'credit_card' ORDER BY slug`).all() as { slug: string }[]).map(
    (r) => r.slug
  ),
];
for (const slug of groupSlugs) {
  const dir = `groups/${slug}`;
  for (const unit of UNITS) {
    await capture(`${dir}/cc-ledger.${unit}.json`, () => creditCardGroupLedgerResponse(slug, unit));
    await capture(`${dir}/cc-lanes.${unit}.json`, () => ccGroupLanesResponse(slug, unit));
    await capture(`${dir}/daily-series.${unit}.json`, () => groupDailySeriesResponse(slug, unit, 0, false));
  }
}

// Pages.
for (const unit of UNITS) {
  await capture(`pages/liabilities-glance.${unit}.json`, () => buildLiabilitiesGlance(LIABILITIES_ROOT_SLUG, unit));
  await capture(`pages/page-bundle.${unit}.json`, () => buildDashboardPageBundle(unit));
  // The bundle's `upcoming_payments`, built on its own so it is captured even when the bundle throws.
  await capture(`pages/upcoming-payments.${unit}.json`, () => buildUpcomingPayments(today, unit));
  for (const range of ["1y", "total"] as const) {
    await capture(`pages/expenses-spent.${range}.${unit}.json`, () => cachedExpensesSpentPayload(parseSpentOptions({}, unit), range));
  }
  await capture(`pages/expenses-summary.${unit}.json`, () => cachedFlowsExpensesSummary(unit));
  await capture(`pages/financing-candidates.${unit}.json`, () => cachedFlowsExpensesFinancingCandidates(unit));
  for (const mode of ["split", "total"] as const) {
    await capture(`pages/flows-overview.${mode}.${unit}.json`, () => buildFlowsOverviewPayload(unit, mode, null));
  }
  await capture(`pages/latest-movements.${unit}.json`, () => buildLatestMovements(100, unit));
}

const tablesAfter = dumpTables("");
if (tablesAfter !== tablesBefore) {
  console.log("note: building the payloads changed the dumped tables; written under tables-after/");
  dumpTables("tables-after");
}

// The checks of `verify-cc-billed-cuotas.ts` (statement-billed cuotas against the ledger) and the
// statement-side inputs of the financing identity (`ccFinancingIdentity.test.ts`: the section-3
// charges by date and the plan interest), per card master, read-only.
for (const m of masters) {
  await capture(`verify/billed-cuotas/${m.account_id}.json`, () => ccBilledCuotasIdentity(m.account_id));
  await capture(`verify/financing-identity/${m.account_id}.json`, () => ({
    section3_by_date: ccSection3FinancingFrameByDate(m.account_id),
    installment_interest: ccInstallmentInterestForAccount(m.account_id),
  }));
}

// The derived writers the card-line write funnel runs (`cards/lineWrites.ts`), re-run as a pure
// recompute (no `affectedEvidenceFromYmd`) for every card master on the copy, and the tables dumped
// again under `tables-rewritten/` (always), so a change in the writers shows up even when the
// stored rows of the copy were written by older code.
for (const m of masters) {
  await capture(`rewrite/${m.account_id}.json`, () => ({
    billing_month_rows: recomputeCcBillingMonthBalances(m.account_id),
    valuation_points: upsertCreditCardValuationsFromLedger(m.account_id),
  }));
}
dumpTables("tables-rewritten");

// Last: the bank cupo recheck writes its verdicts.
for (const issuer of bankCupoCaptureIssuers()) {
  await capture(`bank-cupo-recheck/${issuer}.json`, () => judgeLatestBankCupoCapture({ issuer, recheck: true }));
}

const seconds = ((performance.now() - started) / 1000).toFixed(1);
console.log(`today ${today}; ${masters.length} card master(s), ${groupSlugs.length} group(s); ${written} file(s) → ${outDir} in ${seconds} s`);
if (errors.length > 0) {
  console.log(`${errors.length} payload(s) recorded an error:`);
  for (const e of errors) console.log(`  ${e.file}: ${e.error}`);
}
db.close();
