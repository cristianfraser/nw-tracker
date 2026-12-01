import type { CurrencyCode } from "nw-tracker-contracts";
import { db } from "./db.js";
import { chileWallClockAt } from "./chileDate.js";
import { ccOwedByCurrency, ccOwedTotalIn, foreignOwedIn, type CcOwedByCurrency } from "./ccOwedByCurrency.js";
import { isHomeCurrency, roundToCurrency } from "./displayUnits.js";

/**
 * A stored verdict's owed figures. Every stored detail keeps its foreign side per currency
 * (`owed.foreign`; migration 341 rewrote the details that carried the dollars under `owed.usd`) and
 * its billing-frame side with its currency (`owed.frame`; migration 395 rewrote the details that
 * carried the pesos under `owed.clp`), so one without either throws.
 */
function storedOwed(snapshotId: number, detail: CheckDetail): CcOwedByCurrency | null {
  const owed = detail.owed;
  if (owed != null && owed.foreign == null) {
    throw new Error(`cc_bank_cupo_checks: the stored verdict of snapshot ${snapshotId} has no per-currency foreign owed (owed.foreign)`);
  }
  if (owed != null && owed.frame?.currency == null) {
    throw new Error(`cc_bank_cupo_checks: the stored verdict of snapshot ${snapshotId} has no billing-frame owed (owed.frame)`);
  }
  return owed;
}

/**
 * The bank's cupo utilizado per card and currency (`santanderBankCupo.ts`) against what the app
 * says the card owes in that currency (`ccOwedByCurrency.ts`), judged once per snapshot, right
 * after the import that recorded it — `check:cc-bank-cupo`, a nightly step that fails on a
 * mismatch.
 *
 * The two sides share the bank's identity (utilizado = SALDO INICIAL + saldo capital cuotas +
 * unbilled feed rows), so they agree to the cent in dollars and to the peso in pesos: the app's
 * saldo capital cuotas is each plan's printed principal less the cuotas already billed, which is
 * the bank's (`installmentRemainderAfterFacturacionClp`). Any difference is a real one. A snapshot whose feed states another close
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
  // The card's billing frame side when the snapshot is in the frame currency, else that foreign side.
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

type CheckDetail = { reason: string | null; owed: CcOwedByCurrency | null };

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
    const owed = owedFor(snapshot.account_id, chileWallClockAt(new Date(snapshot.observed_at)).ymd);
    const judgement = judgeBankCupo(snapshot, owed);
    const detail: CheckDetail = { reason: judgement.reason, owed };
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

const selPreviousVerdict = db.prepare(
  `SELECT k.status, k.diff FROM cc_bank_cupo_checks k
   JOIN cc_bank_cupo_snapshots s ON s.id = k.snapshot_id
   JOIN cc_bank_cupo_captures c ON c.id = s.capture_id
   WHERE s.account_id = ? AND s.currency = ? AND c.observed_at < ?
   ORDER BY c.observed_at DESC, s.id DESC LIMIT 1`
);

/**
 * The verdict on the same card and currency at the latest earlier observation — not the same
 * observation recorded twice (the balance poll's summary and the card feed of the same session
 * share their `observed_at`).
 */
export function previousBankCupoVerdict(snapshot: BankCupoSnapshot): { status: BankCupoCheckStatus; diff: number | null } | null {
  return (
    (selPreviousVerdict.get(snapshot.account_id, snapshot.currency, snapshot.observed_at) as
      | { status: BankCupoCheckStatus; diff: number | null }
      | undefined) ?? null
  );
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
    const onFrame = o != null && s.currency === o.frame.currency;
    // The old allowance was a coin per unbilled cuota, on the frame side only.
    const tolerance = onFrame && v.tolerance ? ` (tolerance ${fmtAmount(v.tolerance, s.currency)})` : "";
    lines.push(
      `  ${cur}: bank ${bank} · app ${fmtAmount(v.app_owed, s.currency)} · ${fmtSigned(v.diff, s.currency)}${tolerance} ${verdict}`
    );
    if (!o) continue;
    const month = o.last_closed_billing_month ? `${o.last_closed_billing_month}, close ${o.close_iso}` : "no close yet";
    lines.push(
      onFrame
        ? `     app = facturado ${fmtAmount(o.frame.facturado, s.currency)} (${month}) + cuotas por facturar ` +
            `${fmtAmount(o.frame.installment_remainder, s.currency)} (${o.frame.remaining_cuotas}) + later lines ` +
            `${fmtAmount(o.frame.open_cycle_lines, s.currency)}`
        : (() => {
            // A stream with cuota plans states its own cuotas por facturar (docs/card-statement-streams-plan.md §C).
            const f = foreignOwedIn(o, s.currency);
            const cuotas =
              f.installment_remainder != null
                ? ` + cuotas por facturar ${fmtAmount(f.installment_remainder, s.currency)} (${f.remaining_cuotas})`
                : "";
            return `     app = facturado ${fmtAmount(f.facturado, s.currency)} (${month})${cuotas} + later lines ${fmtAmount(f.open_cycle_lines, s.currency)}`;
          })()
    );
  }
  return lines.join("\n");
}

/** The card page's view of the latest snapshot per currency and its verdict. */
export type CcBankCupoStatus = {
  observed_at: string;
  currencies: {
    currency: CurrencyCode;
    cupo_total: number;
    cupo_utilizado: number;
    cupo_disponible: number;
    app_owed: number | null;
    diff: number | null;
    /** Null until the check has judged the snapshot. */
    status: BankCupoCheckStatus | null;
    reason: string | null;
  }[];
};

const selLatestAccountSnapshots = db.prepare(
  `SELECT s.id, s.currency, c.observed_at, s.cupo_total, s.cupo_utilizado, s.cupo_disponible,
          k.status, k.app_owed, k.diff, k.detail
   FROM cc_bank_cupo_snapshots s
   JOIN cc_bank_cupo_captures c ON c.id = s.capture_id
   LEFT JOIN cc_bank_cupo_checks k ON k.snapshot_id = s.id
   WHERE s.account_id = ?
     AND s.capture_id = (SELECT MAX(capture_id) FROM cc_bank_cupo_snapshots WHERE account_id = ?)
   ORDER BY s.currency`
);

export function latestBankCupoForAccount(accountId: number): CcBankCupoStatus | null {
  const rows = selLatestAccountSnapshots.all(accountId, accountId) as {
    id: number;
    currency: CurrencyCode;
    observed_at: string;
    cupo_total: number;
    cupo_utilizado: number;
    cupo_disponible: number;
    status: BankCupoCheckStatus | null;
    app_owed: number | null;
    diff: number | null;
    detail: string | null;
  }[];
  if (rows.length === 0) return null;
  return {
    observed_at: rows[0]!.observed_at,
    currencies: rows.map((r) => ({
      currency: r.currency,
      cupo_total: r.cupo_total,
      cupo_utilizado: r.cupo_utilizado,
      cupo_disponible: r.cupo_disponible,
      app_owed: r.app_owed,
      diff: r.diff,
      status: r.status,
      reason: r.detail ? ((JSON.parse(r.detail) as CheckDetail).reason ?? null) : null,
    })),
  };
}
