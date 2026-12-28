import { db } from "./db.js";
import { chileWallClockAt } from "./chileDate.js";
import { ccOwedByCurrency, ccOwedDatedFrom, ccOwedTotalIn, owedStreamIn, type CcOwedByCurrency } from "./ccOwedByCurrency.js";
import { isHomeCurrency, roundToCurrency } from "./displayUnits.js";

/**
 * A stored verdict's owed figures. Every stored detail keeps its owed per stream with the frame's
 * currency (`owed.frame_currency`, `owed.streams`; migration 402 rewrote the details that kept a
 * `frame` block and `non-frame` entries, after 341 and 395 rewrote older ones), so one without them throws.
 */
function storedOwed(snapshotId: number, detail: CheckDetail): CcOwedByCurrency | null {
  const owed = detail.owed;
  if (owed != null && (typeof owed.frame_currency !== "string" || !Array.isArray(owed.streams))) {
    throw new Error(`cc_bank_cupo_checks: the stored verdict of snapshot ${snapshotId} has no owed per stream (owed.frame_currency, owed.streams)`);
  }
  return owed;
}

/**
 * The bank's cupo utilizado per card and currency (`santanderBankCupo.ts`) against what the app
 * says the card owes in that currency (`ccOwedByCurrency.ts`), judged right after the import that
 * recorded it, and again when a statement or a plan of the card lands (`rejudgeCardBankCupo`).
 *
 * The two sides share the bank's identity (utilizado = SALDO INICIAL + saldo capital cuotas +
 * unbilled feed rows), so they agree to the cent in dollars and to the peso in pesos: the app's
 * saldo capital cuotas is each plan's printed principal less the cuotas already billed, which is
 * the bank's (`installmentRemainderAfterFacturacion`). Any difference is a real one. A snapshot whose feed states another close
 * than the app's latest is not comparable (`indeterminate`): the two sides would frame the debt
 * across different facturaciones.
 */
export type BankCupoCheckStatus = "ok" | "mismatch" | "indeterminate";

export type BankCupoSnapshot = {
  id: number;
  account_id: number;
  currency: string;
  observed_at: string;
  plastic_last4: string;
  cupo_total: number;
  cupo_utilizado: number;
  cupo_disponible: number;
  feed_close_iso: string | null;
};

export type BankCupoJudgement = {
  status: BankCupoCheckStatus;
  app_owed: number | null;
  diff: number | null;
  /**
   * 0 when judged: every currency is compared exactly, to its coin. A verdict stored before
   * 2026-11-12 carries the old allowance of a peso per unbilled cuota (on the frame side), which the
   * report still prints.
   */
  tolerance: number | null;
  reason: string | null;
};

export type BankCupoVerdict = BankCupoJudgement & {
  snapshot: BankCupoSnapshot;
  owed: CcOwedByCurrency | null;
  /** Judged by this run (false: an earlier run's verdict on the same snapshot). */
  fresh: boolean;
};

export function judgeBankCupo(snapshot: BankCupoSnapshot, owed: CcOwedByCurrency): BankCupoJudgement {
  if (snapshot.feed_close_iso != null && owed.close_iso !== snapshot.feed_close_iso) {
    return {
      status: "indeterminate",
      app_owed: null,
      diff: null,
      tolerance: null,
      reason:
        `the feed states the close ${snapshot.feed_close_iso} but the app's latest is ` +
        `${owed.close_iso ?? "none"}`,
    };
  }
  // The stream in the snapshot's currency (the frame's or another).
  const appOwed = ccOwedTotalIn(owed, snapshot.currency);
  // `|| 0`: the rounding can yield −0, which would be stored and compared as a distinct value.
  const diff = roundToCurrency(appOwed - snapshot.cupo_utilizado, snapshot.currency) || 0;
  return {
    status: diff === 0 ? "ok" : "mismatch",
    app_owed: appOwed,
    diff,
    tolerance: 0,
    reason: null,
  };
}

type CaptureRow = {
  id: number;
  source_file: string;
  observed_at: string | null;
  error: string | null;
  checked_at: string | null;
};

const selLatestCapture = db.prepare(
  `SELECT id, source_file, observed_at, error, checked_at FROM cc_bank_cupo_captures
   WHERE issuer = ? ORDER BY id DESC LIMIT 1`
);
const selCaptureIssuers = db.prepare(`SELECT DISTINCT issuer FROM cc_bank_cupo_captures ORDER BY issuer`);

/** The issuers with a cupo capture on record, by slug. */
export function bankCupoCaptureIssuers(): string[] {
  return (selCaptureIssuers.all() as { issuer: string }[]).map((r) => r.issuer);
}
const markCaptureChecked = db.prepare(`UPDATE cc_bank_cupo_captures SET checked_at = datetime('now') WHERE id = ?`);
const selCaptureSnapshots = db.prepare(
  `SELECT s.id, s.account_id, s.currency, c.observed_at, s.plastic_last4, s.cupo_total, s.cupo_utilizado,
          s.cupo_disponible, s.feed_close_iso
   FROM cc_bank_cupo_snapshots s
   JOIN cc_bank_cupo_captures c ON c.id = s.capture_id
   WHERE s.capture_id = ?
   ORDER BY s.account_id, s.currency`
);
const selCheck = db.prepare(
  `SELECT status, app_owed, diff, tolerance, detail FROM cc_bank_cupo_checks WHERE snapshot_id = ?`
);
const upsertCheck = db.prepare(
  `INSERT INTO cc_bank_cupo_checks (snapshot_id, status, app_owed, diff, tolerance, detail)
   VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(snapshot_id) DO UPDATE SET
     checked_at = datetime('now'), status = excluded.status, app_owed = excluded.app_owed,
     diff = excluded.diff, tolerance = excluded.tolerance, detail = excluded.detail`
);

const setCheckDetail = db.prepare(`UPDATE cc_bank_cupo_checks SET detail = ? WHERE snapshot_id = ?`);

type CheckDetail = {
  reason: string | null;
  owed: CcOwedByCurrency | null;
  /** What of `owed` is dated the reading's day or later (`ccOwedDatedFrom`); absent on a verdict stored before 2026-12-28. */
  dated_from_day?: Record<string, number>;
};

export type BankCupoRun = {
  issuer: string;
  capture: {
    id: number;
    source_file: string;
    observed_at: string | null;
    /** An earlier run already reported this capture. */
    already_checked: boolean;
  } | null;
  /** The fetcher's reason when the latest feed carried no summary. */
  capture_error: string | null;
  verdicts: BankCupoVerdict[];
};

/**
 * Judge an issuer's latest capture's snapshots — only the latest: an older one describes a ledger
 * state that later imports have moved on from. Each issuer's captures are judged apart (two banks
 * posting hourly would otherwise hide each other). A snapshot is judged once; `recheck` judges it
 * again against the ledger as it stands now.
 */
export function judgeLatestBankCupoCapture(opts: {
  issuer: string;
  recheck?: boolean;
  owedFor?: (accountId: number, asOfIso: string) => CcOwedByCurrency;
}): BankCupoRun {
  const owedFor = opts.owedFor ?? ccOwedByCurrency;
  const issuer = opts.issuer;
  const capture = selLatestCapture.get(issuer) as CaptureRow | undefined;
  if (!capture) return { issuer, capture: null, capture_error: null, verdicts: [] };
  const header = {
    id: capture.id,
    source_file: capture.source_file,
    observed_at: capture.observed_at,
    already_checked: capture.checked_at != null && !opts.recheck,
  };
  markCaptureChecked.run(capture.id);
  if (capture.error != null) return { issuer, capture: header, capture_error: capture.error, verdicts: [] };

  const verdicts: BankCupoVerdict[] = [];
  for (const snapshot of selCaptureSnapshots.all(capture.id) as BankCupoSnapshot[]) {
    const stored = selCheck.get(snapshot.id) as
      | { status: BankCupoCheckStatus; app_owed: number | null; diff: number | null; tolerance: number | null; detail: string }
      | undefined;
    if (stored && !opts.recheck) {
      // json-ok: detail is this module's own CheckDetail, stored below
      const detail = JSON.parse(stored.detail) as CheckDetail;
      verdicts.push({
        snapshot,
        status: stored.status,
        app_owed: stored.app_owed,
        diff: stored.diff,
        tolerance: stored.tolerance,
        reason: detail.reason,
        owed: storedOwed(snapshot.id, detail),
        fresh: false,
      });
      continue;
    }
    const day = chileWallClockAt(new Date(snapshot.observed_at)).ymd;
    const owed = owedFor(snapshot.account_id, day);
    const judgement = judgeBankCupo(snapshot, owed);
    const detail: CheckDetail = { reason: judgement.reason, owed, dated_from_day: ccOwedDatedFrom(snapshot.account_id, day) };
    upsertCheck.run(
      snapshot.id,
      judgement.status,
      judgement.app_owed,
      judgement.diff,
      judgement.tolerance,
      JSON.stringify(detail)
    );
    verdicts.push({ ...judgement, snapshot, owed, fresh: true });
  }
  return { issuer, capture: header, capture_error: null, verdicts };
}

const selJudgedSnapshots = db.prepare(
  `SELECT s.id, s.account_id, s.currency, c.observed_at, s.plastic_last4, s.cupo_total, s.cupo_utilizado,
          s.cupo_disponible, s.feed_close_iso, k.status, k.app_owed, k.diff, k.tolerance, k.detail
   FROM cc_bank_cupo_snapshots s
   JOIN cc_bank_cupo_captures c ON c.id = s.capture_id
   JOIN cc_bank_cupo_checks k ON k.snapshot_id = s.id
   WHERE s.account_id = ? AND c.id = (SELECT MAX(l.id) FROM cc_bank_cupo_captures l WHERE l.issuer = c.issuer)
   ORDER BY s.currency`
);

/**
 * Judges a card's reading in its issuer's latest capture again, after a statement or a plan of the
 * card landed: the verdict follows from what is on file, whichever of the two came first. A reading
 * no run has judged yet is left to its check. When a verdict changed, `settle` gets the card's verdicts
 * (`fresh`: those that changed) in the transaction that stores them; judging stays out of it, where the
 * caches serve.
 *
 * What is on file by now may hold purchases made after the reading, which the bank's figure lacks.
 * So what is dated the reading's day or later counts as it stood when it was first judged. When that
 * part has changed since and the two sides still differ, the difference proves nothing and the stored
 * verdict stands until the next reading. A verdict that stands on the same figures still takes the terms they
 * follow from now, so the stored detail is the same whichever document came first.
 */
export function rejudgeCardBankCupo(accountId: number, settle: (verdicts: readonly BankCupoVerdict[]) => void): void {
  const rows = selJudgedSnapshots.all(accountId) as (BankCupoSnapshot & {
    status: BankCupoCheckStatus; app_owed: number | null; diff: number | null; tolerance: number | null; detail: string;
  })[];
  const first = rows[0];
  if (!first) return;
  const day = chileWallClockAt(new Date(first.observed_at)).ymd;
  const owed = ccOwedByCurrency(accountId, day);
  let datedNow: Record<string, number> | null = null;
  const changed: { verdict: BankCupoVerdict; detail: CheckDetail }[] = [];
  /** Verdicts that stand, with the app's terms they follow from now. */
  const terms: { snapshotId: number; detail: CheckDetail }[] = [];
  const verdicts = rows.map((row): BankCupoVerdict => {
    const { status, app_owed, diff, tolerance, detail: detailText, ...snapshot } = row;
    // json-ok: detail is this module's own CheckDetail
    const stored = JSON.parse(detailText) as CheckDetail;
    const kept: BankCupoVerdict = { snapshot, status, app_owed, diff, tolerance, reason: stored.reason, owed: storedOwed(row.id, stored), fresh: false };
    const judged = judgeBankCupo(snapshot, owed);
    if (judged.status === "mismatch") {
      datedNow ??= ccOwedDatedFrom(accountId, day);
      const now = datedNow[row.currency] ?? 0;
      const then = stored.dated_from_day === undefined ? null : (stored.dated_from_day[row.currency] ?? 0);
      if (then !== now) {
        const asRead = then === null ? null : roundToCurrency(ccOwedTotalIn(owed, row.currency) - now + then, row.currency);
        if (asRead !== row.cupo_utilizado) return kept;
        Object.assign(judged, { status: "ok", app_owed: asRead, diff: 0 });
      }
    }
    const detail: CheckDetail = { reason: judged.reason, owed, dated_from_day: stored.dated_from_day };
    if (judged.status === status && judged.diff === diff) {
      if (JSON.stringify(detail) !== detailText) terms.push({ snapshotId: row.id, detail });
      return { ...kept, reason: judged.reason, owed };
    }
    const verdict: BankCupoVerdict = { ...judged, snapshot, owed, fresh: true };
    changed.push({ verdict, detail });
    return verdict;
  });
  if (changed.length === 0 && terms.length === 0) return;
  db.transaction(() => {
    for (const t of terms) setCheckDetail.run(JSON.stringify(t.detail), t.snapshotId);
    if (changed.length === 0) return;
    for (const { verdict: v, detail } of changed) upsertCheck.run(v.snapshot.id, v.status, v.app_owed, v.diff, v.tolerance, JSON.stringify(detail));
    settle(verdicts);
  })();
}

/** A log's amount: pesos «$1.234», dollars «US$1,23», any other currency «EUR 1,23». */
function fmtAmount(n: number, currency: string): string {
  if (isHomeCurrency(currency)) return `$${Math.round(n).toLocaleString("es-CL")}`; // convention-ok: a server log line, not UI copy
  const prefix = currency === "usd" ? "US$" : `${currency.toUpperCase()} `; // convention-ok: the report's dollar label is its own
  return `${prefix}${n.toLocaleString("es-CL", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; // convention-ok: a server log line, not UI copy
}

function fmtSigned(n: number, currency: string): string {
  return `${n > 0 ? "+" : n < 0 ? "−" : "±"}${fmtAmount(Math.abs(n), currency)}`;
}

/** Plain-text report, one block per card: the bank, the app, the gap and the app's terms. */
export function formatBankCupoReport(
  verdicts: readonly BankCupoVerdict[],
  accountName: (accountId: number) => string
): string {
  const lines: string[] = [];
  let lastAccount: number | null = null;
  for (const v of verdicts) {
    const s = v.snapshot;
    if (s.account_id !== lastAccount) {
      const at = chileWallClockAt(new Date(s.observed_at));
      const hhmm = `${String(at.hour).padStart(2, "0")}:${String(at.minute).padStart(2, "0")}`;
      lines.push(`${accountName(s.account_id)} (·${s.plastic_last4}) — bank ${at.ymd} ${hhmm} Chile`);
      lastAccount = s.account_id;
    }
    const cur = s.currency.toUpperCase();
    const bank = fmtAmount(s.cupo_utilizado, s.currency);
    if (v.status === "indeterminate" || v.app_owed == null || v.diff == null) {
      lines.push(`  ${cur}: bank ${bank} · not comparable — ${v.reason ?? "no app figure"}`);
      continue;
    }
    const verdict = v.status === "ok" ? "ok" : "MISMATCH";
    const o = v.owed;
    const onFrame = o != null && s.currency === o.frame_currency;
    // The old allowance was a coin per unbilled cuota, on the frame side only.
    const tolerance = onFrame && v.tolerance ? ` (tolerance ${fmtAmount(v.tolerance, s.currency)})` : "";
    lines.push(
      `  ${cur}: bank ${bank} · app ${fmtAmount(v.app_owed, s.currency)} · ${fmtSigned(v.diff, s.currency)}${tolerance} ${verdict}`
    );
    if (!o) continue;
    const month = o.last_closed_billing_month ? `${o.last_closed_billing_month}, close ${o.close_iso}` : "no close yet";
    // Every stream states its own cuotas por facturar (docs/history/card-statement-streams-plan.md §C), a stream without plans none.
    const st = owedStreamIn(o, s.currency);
    const cuotas =
      onFrame || st.remaining_cuotas > 0 || st.installment_remainder !== 0
        ? ` + cuotas por facturar ${fmtAmount(st.installment_remainder, s.currency)} (${st.remaining_cuotas})`
        : "";
    lines.push(`     app = facturado ${fmtAmount(st.facturado, s.currency)} (${month})${cuotas} + later lines ${fmtAmount(st.open_cycle_lines, s.currency)}`);
  }
  return lines.join("\n");
}
