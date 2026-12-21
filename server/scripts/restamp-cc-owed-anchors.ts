/**
 * One-off: write every card's per-currency walk anchors (`cc_owed_anchors`, migration 259,
 * docs/history/holdings-cards-plan.md) and re-value its `valuations` rows at their own date's rate.
 *
 * Month-end anchors come from the statement frame split by currency
 * (`ccLedgerStatementClosingPointsNative`). Each stored daily stamp (a non-month-end row) froze the
 * old walk, whose dollars sat at the debt-frame rate; it is split as: dollars = the native dollar
 * walk from the month-end before it, pesos = the stamp − those dollars' old-frame pesos (the
 * old-frame dollar part of the month-end anchor plus the old-frame pesos of the dollar evidence
 * since). A stamp equal to the old walk thus becomes the native walk, and a card without dollars
 * keeps every peso. Then the ordinary writer runs (month-ends, today's stamp, every row re-valued).
 *
 * Cards without a plan ledger keep their CLP rows (the walk reads them as peso anchors).
 *
 * A card whose billing frame is not pesos (`cardBillingCurrency`: its issuer's primary currency,
 * docs/history/card-billing-frame-plan.md) has no peso walk to split. What older code stored for it is
 * repaired instead: its empty peso anchor rows (a peso amount of 0 beside its frame's) are dropped
 * — a non-zero one throws, the card never billed pesos —, its billing-month snapshot is rebuilt
 * under its frame (`recomputeCcBillingMonthBalances`), and the ordinary writer runs. No real card
 * qualifies; it repairs a generated (demo / dev) database without regenerating it.
 *
 * Report-first: without `--apply` the whole transaction is rolled back after printing. The report
 * names, per non-peso card, every date left with only a peso `valuations` row (no anchor of its
 * per-currency walk on that date): such a row is no anchor of that card's walk.
 *
 * It opens whatever database db.ts resolves, and importing db.ts applies pending migrations even
 * in report mode. Point it at a database explicitly:
 *
 *   NW_TRACKER_TEST_DB=<file under server/data/ or absolute path> npx tsx scripts/restamp-cc-owed-anchors.ts [--apply]
 *
 * (from server/; the non-peso repair is for generated demo / dev databases). It refuses to run
 * without `NW_TRACKER_TEST_DB` unless `--primary` is given: the peso-anchor restamp on the primary
 * database (.claude/rules/cards.md) is a legitimate operation, but it must be asked for by name.
 *
 *   npx tsx scripts/restamp-cc-owed-anchors.ts --primary [--apply]
 */
import type { CcOwedNative } from "../src/ccBillingBalances.js";

const primary = process.argv.includes("--primary");
if (!process.env.NW_TRACKER_TEST_DB && !primary) {
  console.error(
    "restamp-cc-owed-anchors: set NW_TRACKER_TEST_DB=<database> to choose the database, or pass --primary to run on the " +
      "primary database (importing db.ts applies its pending migrations, even in report mode)."
  );
  process.exit(2);
}
if (process.env.NW_TRACKER_TEST_DB && primary) {
  console.error("restamp-cc-owed-anchors: --primary and NW_TRACKER_TEST_DB both given — pick one database.");
  process.exit(2);
}

// Imported only after the database check: importing db.ts opens the database and migrates it.
const { db } = await import("../src/db.js");
const { accountBucketKindSlug } = await import("../src/accountBucket.js");
const { ccOwedIn, normalizedPostCloseLines } = await import("../src/ccBillingBalances.js");
const { cardBillingCurrency } = await import("../src/cards/cardCurrencies.js");
const { recomputeCcBillingMonthBalances } = await import("../src/ccBillingMonthBalancesRecompute.js");
const { HOME_CURRENCY } = await import("../src/displayUnits.js");
const {
  ccLedgerStatementClosingPointsFrame,
  ccLedgerStatementClosingPointsNative,
  upsertCreditCardValuationsFromLedger,
  writeCcOwedAnchor,
} = await import("../src/ccCreditCardValuations.js");
const { planCount } = await import("../src/cards/purchases.js");

const apply = process.argv.includes("--apply");

const accounts = (
  db
    .prepare(
      `SELECT a.id, a.name, g.slug AS bucket_slug
       FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
       ORDER BY a.id`
    )
    .all() as { id: number; name: string; bucket_slug: string }[]
).filter((a) => accountBucketKindSlug(a.bucket_slug) === "credit_card");

class Rollback extends Error {}

/** Dollars (native) and their old-frame pesos in (fromIso, toIso], deduped like the walk. */
function usdEvidence(accountId: number, fromIso: string, toIso: string): { usd: number; oldClp: number } {
  const seen = new Set<string>();
  let usd = 0;
  let oldClp = 0;
  for (const e of normalizedPostCloseLines(accountId)) {
    if (e.iso <= fromIso || e.iso > toIso || seen.has(e.key)) continue;
    seen.add(e.key);
    if (e.currency !== "usd") continue;
    if (e.amount != null) usd += e.amount;
    if (e.frame_value != null) oldClp += e.frame_value;
  }
  return { usd, oldClp };
}

/** Valuation rows of a card that a write changed (whole pesos), with the largest move. */
function valuationChanges(accountId: number, before: ReadonlyMap<string, number>): { changed: number; total: number; maxAbs: number; maxDate: string } {
  const after = db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ?`).all(accountId) as {
    as_of_date: string;
    value: number;
  }[];
  let changed = 0;
  let maxAbs = 0;
  let maxDate = "";
  for (const r of after) {
    const old = before.get(r.as_of_date);
    if (old != null && Math.round(old) === Math.round(r.value)) continue;
    changed += 1;
    const d = old == null ? 0 : Math.abs(r.value - old);
    if (d > maxAbs) {
      maxAbs = d;
      maxDate = r.as_of_date;
    }
  }
  return { changed, total: after.length, maxAbs, maxDate };
}

const valuationsOf = (accountId: number) =>
  new Map(
    (db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ?`).all(accountId) as { as_of_date: string; value: number }[]).map(
      (r) => [r.as_of_date, r.value]
    )
  );

const currencyCounts = (table: "cc_owed_anchors" | "cc_billing_month_metrics", accountId: number): string =>
  (db.prepare(`SELECT currency, COUNT(*) AS n FROM ${table} WHERE account_id = ? GROUP BY currency ORDER BY currency`).all(accountId) as { currency: string; n: number }[])
    .map((r) => `${r.currency} ${r.n}`)
    .join(", ") || "none";

/**
 * A card billed in another frame than pesos: drop its empty peso anchors (a non-zero one throws),
 * rebuild its month snapshot under the frame, rewrite its anchors and valuations.
 */
function repairNonPesoFrameCard(a: { id: number; name: string }, frame: string): number {
  const before = valuationsOf(a.id);
  const anchorsBefore = currencyCounts("cc_owed_anchors", a.id);
  const metricsBefore = currencyCounts("cc_billing_month_metrics", a.id);
  const pesoAnchors = db
    .prepare(`SELECT as_of_date, amount FROM cc_owed_anchors WHERE account_id = ? AND currency = ?`)
    .all(a.id, HOME_CURRENCY) as { as_of_date: string; amount: number }[];
  const nonZero = pesoAnchors.filter((r) => r.amount !== 0);
  if (nonZero.length > 0) {
    throw new Error(
      `#${a.id} ${a.name}: bills in ${frame.toUpperCase()} but owes pesos in ${nonZero.length} anchor(s) ` +
        `(first ${nonZero[0]!.as_of_date}: ${nonZero[0]!.amount}) — its issuer bills no pesos; fix the data`
    );
  }
  db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ? AND currency = ?`).run(a.id, HOME_CURRENCY);
  recomputeCcBillingMonthBalances(a.id);
  upsertCreditCardValuationsFromLedger(a.id);
  const v = valuationChanges(a.id, before);
  // A peso valuation on a date with no anchor is no anchor of this card's per-currency walk: named, not touched.
  const pesoOnly = (
    db
      .prepare(
        `SELECT v.as_of_date FROM valuations v
         WHERE v.account_id = ? AND NOT EXISTS (
           SELECT 1 FROM cc_owed_anchors o WHERE o.account_id = v.account_id AND o.as_of_date = v.as_of_date
         ) ORDER BY v.as_of_date`
      )
      .all(a.id) as { as_of_date: string }[]
  ).map((r) => r.as_of_date);
  console.log(
    `#${a.id} ${a.name}: frame ${frame.toUpperCase()} — ${pesoAnchors.length} empty peso anchor row(s) dropped; ` +
      `anchors ${anchorsBefore} → ${currencyCounts("cc_owed_anchors", a.id)}; ` +
      `month metrics ${metricsBefore} → ${currencyCounts("cc_billing_month_metrics", a.id)}; ` +
      `valuations changed ${v.changed}/${v.total}` +
      (v.changed ? `, largest ${Math.round(v.maxAbs).toLocaleString("en")} on ${v.maxDate}` : "") +
      (pesoOnly.length
        ? `; ${pesoOnly.length} date(s) left with only a peso valuations row (no anchor): ${pesoOnly.join(", ")}`
        : "")
  );
  return v.changed;
}

let grandChanged = 0;
try {
  db.transaction(() => {
    for (const a of accounts) {
      const frame = cardBillingCurrency(a.id);
      if (frame !== HOME_CURRENCY) {
        grandChanged += repairNonPesoFrameCard(a, frame);
        continue;
      }
      if (planCount(a.id) === 0) {
        console.log(`#${a.id} ${a.name}: no plan ledger — CLP rows stay the walk's anchors`);
        continue;
      }
      const before = new Map(
        (
          db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ?`).all(a.id) as {
            as_of_date: string;
            value: number;
          }[]
        ).map((r) => [r.as_of_date, r.value])
      );
      const native = ccLedgerStatementClosingPointsNative(a.id) ?? [];
      const oldFrame = new Map((ccLedgerStatementClosingPointsFrame(a.id) ?? []).map((p) => [p.as_of_date, p.value]));
      const monthEnds = native.map((p) => p.as_of_date).sort();
      const nativeByDate = new Map(native.map((p) => [p.as_of_date, p.owed]));

      let stamps = 0;
      for (const [date, value] of before) {
        if (nativeByDate.has(date)) continue;
        const m = monthEnds.filter((d) => d < date).at(-1);
        let owed: CcOwedNative;
        if (m == null) {
          owed = { clp: Math.round(value), usd: 0 };
        } else {
          const mOwed = nativeByDate.get(m)!;
          const mOldUsdClp = (oldFrame.get(m) ?? 0) - ccOwedIn(mOwed, "clp");
          const ev = usdEvidence(a.id, m, date);
          const usd = Math.round((ccOwedIn(mOwed, "usd") + ev.usd) * 100) / 100;
          owed = { clp: Math.round(value - mOldUsdClp - ev.oldClp), usd };
        }
        writeCcOwedAnchor(a.id, date, owed);
        stamps += 1;
      }
      upsertCreditCardValuationsFromLedger(a.id);
      const { changed, total, maxAbs, maxDate } = valuationChanges(a.id, before);
      const usdDates = native.filter((p) => ccOwedIn(p.owed, "usd") !== 0).length;
      grandChanged += changed;
      console.log(
        `#${a.id} ${a.name}: ${native.length} month-end anchors (${usdDates} owing dollars), ` +
          `${stamps} stamps split; valuations changed ${changed}/${total}` +
          (changed ? `, largest ${Math.round(maxAbs).toLocaleString("en")} on ${maxDate}` : "")
      );
    }
    if (!apply) throw new Rollback();
  }).immediate();
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
  console.log(`\nReport only (rolled back). ${grandChanged} valuation rows would change; --apply to write.`);
  process.exit(0);
}
console.log(`\nApplied. ${grandChanged} valuation rows changed.`);
