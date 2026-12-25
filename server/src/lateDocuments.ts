import { nextDailyRunAtMs } from "./dailySlot.js";
import { HOME_CURRENCY, isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { documentLateIsRecent, documentLateOn } from "./documentLateDays.js";
import { insertAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { serverConfig } from "./config.js";
import { db } from "./db.js";
import {
  buildImportSyncDocumentCoveragePayload,
  type ImportSyncDocumentCellState,
  type ImportSyncDocumentCoveragePayload,
} from "./importSyncDocumentCoverage.js";
import { ScheduledJob } from "./schedulerKernel.js";
import type { ImportSyncDocumentAccount, ImportSyncDocumentKind } from "./importSyncDocumentTypes.js";

/**
 * An expected bank document that did not arrive (docs/history/document-intake-plan.md, step A). The
 * import-sync matrix knows each column's months and their state; a `missing` month becomes LATE on
 * a fixed day of the following month, and once a Chile day the server raises one notification per
 * newly late (column, month), keyed by {@link lateDocumentConditionKey}; the same check resolves the
 * open ones whose cell is still in the matrix and no longer missing (the document arrived, or its card
 * stopped billing and no document is expected). Whatever made the document not arrive (a renamed mail,
 * a fetch that found nothing, a parser that skipped it), the hole itself is what gets reported.
 */

export { documentLateOn } from "./documentLateDays.js";

export const LATE_DOCUMENT_TITLE = "Document not received";
export const LATE_DOCUMENT_CHECK_FAILED_TITLE = "Document check failed";

const LATE_DOCUMENT_KEY_PREFIX = "late-document:";
/** The condition «Document check failed» reports; the next check that succeeds resolves it. */
export const LATE_DOCUMENT_CHECK_CONDITION_KEY = "late-document-check";

/** The check runs at this Chile hour: after the nightly bank run and the early hourly polls. */
export const LATE_DOCUMENT_CHECK_HOUR = 9;
/** A boot after the day's slot runs the missed check this long after start (the warmers go first). */
const BOOT_CATCH_UP_DELAY_MS = 10 * 60_000;

/** A matrix column, by what it is rather than its label. */
export type LateDocumentColumnKey = {
  account_id: number;
  document_kind: ImportSyncDocumentKind;
  /** A cartola's currency (pesos), or the card column's statement currency (a column naming none: pesos). */
  currency: string;
};

export type LateDocument = LateDocumentColumnKey & {
  month: string;
  /** The Chile day the month's document became late. */
  late_on: string;
  /** For the notification body. */
  label: string;
};

/** The condition «Document not received» reports: one column's month, open while it stays missing. */
export function lateDocumentConditionKey(d: LateDocumentColumnKey & { month: string }): string {
  return `${LATE_DOCUMENT_KEY_PREFIX}${d.account_id}:${d.document_kind}:${d.currency}:${d.month}`;
}

export function lateDocumentColumnKey(acc: ImportSyncDocumentAccount): LateDocumentColumnKey {
  return {
    account_id: acc.account_id,
    document_kind: acc.document_kind,
    // A card column with no currency is a peso-only card's.
    currency: acc.document_kind === "cc_statement" ? (acc.cc_statement_currency ?? HOME_CURRENCY) : HOME_CURRENCY,
  };
}

/**
 * The (column, month) pairs late on `todayYmd`: state `missing`, late day reached, and that day at
 * most `LATE_DOCUMENT_RECENT_DAYS` back. Every other state (`not_due`, `before_first`,
 * `after_last`, a file not imported, an import without its file) is never late. Column order, then
 * newest month first.
 */
export function lateDocuments(
  payload: Pick<ImportSyncDocumentCoveragePayload, "months" | "accounts" | "cells">,
  todayYmd: string
): LateDocument[] {
  const out: LateDocument[] = [];
  payload.accounts.forEach((acc, col) => {
    payload.months.forEach((month, row) => {
      const cell = payload.cells[row]?.[col];
      if (!cell) throw new Error(`late documents: no cell for month ${month}, column ${col}`);
      if (cell.state !== "missing") return;
      const lateOn = documentLateOn(acc.document_kind, month);
      if (lateOn > todayYmd || !documentLateIsRecent(acc.document_kind, month, todayYmd)) return;
      out.push({ ...lateDocumentColumnKey(acc), month, late_on: lateOn, label: acc.label });
    });
  });
  return out;
}

/** Every (column, month) cell of the matrix by its condition key, with the state it shows. */
export function documentCellStatesByConditionKey(
  payload: Pick<ImportSyncDocumentCoveragePayload, "months" | "accounts" | "cells">
): Map<string, ImportSyncDocumentCellState> {
  const out = new Map<string, ImportSyncDocumentCellState>();
  payload.accounts.forEach((acc, col) => {
    payload.months.forEach((month, row) => {
      const cell = payload.cells[row]?.[col];
      if (!cell) throw new Error(`late documents: no cell for month ${month}, column ${col}`);
      out.set(lateDocumentConditionKey({ ...lateDocumentColumnKey(acc), month }), cell.state);
    });
  });
  return out;
}

/**
 * Resolves the open «Document not received» notifications whose cell the matrix still shows and
 * no longer as `missing`. A key whose column or month the matrix no longer has (a card that left
 * the masters, another cartola account) stays open: nothing says the document arrived, and the
 * user resolves it by hand (`POST /api/messages/resolve`). A month resolved because its card's
 * column ended before it (`after_last`) is forgotten too: the document never came, so it is raised
 * again if the card turns out to still bill.
 */
export function resolveArrivedDocuments(cells: ReadonlyMap<string, ImportSyncDocumentCellState>): number {
  const forget = db.prepare(
    `DELETE FROM late_document_notifications
     WHERE @key = '${LATE_DOCUMENT_KEY_PREFIX}' || account_id || ':' || document_kind || ':' || currency || ':' || month`
  );
  let resolved = 0;
  for (const key of openAppMessageKeys(LATE_DOCUMENT_KEY_PREFIX)) {
    const state = cells.get(key);
    if (state == null || state === "missing") continue;
    resolved += resolveAppMessages(key);
    if (state === "after_last") forget.run({ key });
  }
  return resolved;
}

export function lateDocumentMessage(d: LateDocument): string {
  const column = d.document_kind === "cc_statement" && !isHomeCurrency(d.currency) ? `${d.label} ${d.currency.toUpperCase()}` : d.label;
  const noun = d.document_kind === "cc_statement" ? "statement" : "cartola";
  return `${column}: the ${d.month} ${noun} has not arrived (expected by ${d.late_on}).`;
}

/**
 * Raises one notification per late pair not notified before, with its row in
 * `late_document_notifications` (both in one transaction). Returns the pairs notified now.
 */
export function notifyLateDocuments(late: readonly LateDocument[]): LateDocument[] {
  const remember = db.prepare(
    `INSERT OR IGNORE INTO late_document_notifications (account_id, document_kind, currency, month) VALUES (?, ?, ?, ?)`
  );
  return db.transaction(() => {
    const notified: LateDocument[] = [];
    for (const d of late) {
      if (remember.run(d.account_id, d.document_kind, d.currency, d.month).changes === 0) continue;
      insertAppMessage("notification", LATE_DOCUMENT_TITLE, lateDocumentMessage(d), {
        conditionKey: lateDocumentConditionKey(d),
        jobId: null,
      });
      notified.push(d);
    }
    return notified;
  })();
}

/**
 * Today's check: notifies the newly late months and resolves the notified ones that arrived. The
 * coverage builder throws on integrity problems (a statement without its period, a PDF that does
 * not resolve), and writing the notifications can fail too: either raises a «Document check failed»
 * notification under {@link LATE_DOCUMENT_CHECK_CONDITION_KEY} unless one is still open, and the
 * check runs again at tomorrow's slot; the next check that succeeds resolves it.
 */
export function runLateDocumentCheck(todayYmd = chileCalendarTodayYmd()): "ok" | "failed" {
  try {
    const payload = buildImportSyncDocumentCoveragePayload();
    const { notified, resolved } = db.transaction(() => ({
      notified: notifyLateDocuments(lateDocuments(payload, todayYmd)),
      resolved: resolveArrivedDocuments(documentCellStatesByConditionKey(payload)),
    }))();
    if (notified.length > 0) console.log(`late-documents: ${notified.length} document(s) newly late`);
    if (resolved > 0) console.log(`late-documents: ${resolved} late document(s) arrived or no longer expected`);
    resolveAppMessages(LATE_DOCUMENT_CHECK_CONDITION_KEY);
    return "ok";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`late-documents: the check failed — ${msg}`);
    raiseConditionOnce(
      LATE_DOCUMENT_CHECK_CONDITION_KEY,
      LATE_DOCUMENT_CHECK_FAILED_TITLE,
      `The check for documents that did not arrive failed, so none was looked for: ${msg}\n` +
        `The check runs again tomorrow at ${String(LATE_DOCUMENT_CHECK_HOUR).padStart(2, "0")}:00.`,
      { jobId: null }
    );
    return "failed";
  }
}

/**
 * When the check next runs: today's slot while it is ahead; past it, at once (not before
 * `earliestMs`) when today's check has not run; else tomorrow's slot.
 */
export function nextLateDocumentCheckAtMs(input: {
  nowMs: number;
  todayYmd: string;
  lastRunYmd: string | null;
  earliestMs: number;
}): number {
  return nextDailyRunAtMs({ hour: LATE_DOCUMENT_CHECK_HOUR, minute: 0 }, input);
}

/** The Chile day of the last check (in memory: a restart's catch-up re-runs it, the table keeps it quiet). */
let lastRunYmd: string | null = null;
let startedAtMs = 0;

const lateDocumentJob = new ScheduledJob({
  name: "late-documents",
  // A check that failed is `late-document-check`.
  failureCondition: "own",
  enabled: () => serverConfig().lateDocumentCheck,
  next: (nowMs) =>
    nextLateDocumentCheckAtMs({
      nowMs,
      todayYmd: chileCalendarTodayYmd(),
      lastRunYmd,
      earliestMs: startedAtMs + BOOT_CATCH_UP_DELAY_MS,
    }),
  run: async () => {
    const today = chileCalendarTodayYmd();
    // Set first: a failed check waits for tomorrow's slot, it does not loop.
    lastRunYmd = today;
    return runLateDocumentCheck(today);
  },
});

export function startLateDocumentCheck(): void {
  if (lateDocumentJob.isEnabled) return;
  if (!serverConfig().lateDocumentCheck) {
    console.log("late-documents: disabled (LATE_DOCUMENT_CHECK_ENABLED=0, background jobs off, or the demo)");
    return;
  }
  startedAtMs = Date.now();
  lateDocumentJob.start();
}
