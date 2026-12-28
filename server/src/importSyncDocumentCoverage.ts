import { ymCompare, monthKeyFromYmd } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { assertCcStatementsHavePeriodTo } from "./ccStatementMetadata.js";
import {
  assertAllCcStatementPdfsResolvable,
  buildImportSyncDocumentMonths,
  hasImportSyncDocumentForMonth,
} from "./importSyncDocumentFilePath.js";
import { importSyncCartolaSinMovimientosForMonth } from "./importSyncCartolaSinMovimientos.js";
import { listImportSyncDocumentAccounts } from "./importSyncDocumentAccounts.js";
import { importSyncDocumentPathsByMonth, importSyncDocumentRef } from "./importSyncDocumentFile.js";
import { cardOwesNothingFrom } from "./cards/cardDebtKnown.js";
import { cardNavRetired, cardStoppedBilling } from "./cards/lifecycle.js";
import { documentLateIsRecent } from "./documentLateDays.js";
import { addCalendarMonths } from "nw-tracker-contracts";

import type { ImportSyncDocumentAccount } from "./importSyncDocumentTypes.js";
import type { ImportSyncDocumentHistoryGap, ImportSyncDocumentRef } from "nw-tracker-contracts/dto/sync";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { cardStatementGaps } from "./cards/cardStatementGaps.js";
import { HOME_CURRENCY } from "./displayUnits.js";

export type {
  CcStatementCoverageCurrency,
  ImportSyncDocumentAccount,
  ImportSyncDocumentKind,
} from "./importSyncDocumentTypes.js";

/**
 * What a month's cell shows, decided here so the page only picks a mark: a month before the
 * column's first document is `before_first` (drawn empty, counted nowhere); on a column that ends
 * (a card retired or that stopped billing, `importSyncColumnEnds`), a month after its last expected one is `after_last`, the same;
 * and the month in progress with no document yet is `not_due` (its cartola or statement cannot
 * exist before the month ends or the card closes), counted nowhere either.
 */
export type ImportSyncDocumentCellState =
  | "imported"
  | "imported_no_file"
  | "no_movements"
  | "file_not_imported"
  | "missing"
  | "not_due"
  | "before_first"
  | "after_last";

export type ImportSyncDocumentCell = {
  imported: boolean;
  /** The month's source file on disk, as the page opens it (`importSyncDocumentRef`). */
  document: ImportSyncDocumentRef | null;
  /** Cartola for this month has no imported movements (○ marker). */
  file_sin_movimientos?: boolean;
  state: ImportSyncDocumentCellState;
  /** A missing month inside a history gap: its index into the payload's `history_gaps`. */
  history_gap?: number;
};

/**
 * One column's months of a year: those from its first document on, and how many are imported.
 * A column whose only month that year is the one in progress (not due) has `counted` 0.
 */
export type ImportSyncDocumentYearColumn = { counted: number; imported: number };

export type ImportSyncDocumentYear = {
  year: number;
  /** Indexes into `months` / `cells` of this year's months, newest first. */
  month_indexes: number[];
  /**
   * Per column of `accounts`; null = the column has no document by this year, or (a column that
   * ends) none from this year on.
   */
  columns: (ImportSyncDocumentYearColumn | null)[];
  /**
   * Columns with a counted month this year, and those with every counted month imported (both 0
   * in a year whose only month is the one in progress: nothing is due yet).
   */
  columns_counted: number;
  columns_complete: number;
  /** The columns short of a month this year, in column order (the year's line names them). */
  incomplete_columns: number[];
};

export type ImportSyncDocumentCoveragePayload = {
  months: string[];
  accounts: ImportSyncDocumentAccount[];
  cells: ImportSyncDocumentCell[][];
  /** The matrix by year, newest first (the page shows a line per year). */
  years: ImportSyncDocumentYear[];
  /** The open history gaps of the cartola columns (`bankHistoryGaps.ts`): what a missing month's cell points at. */
  history_gaps: ImportSyncDocumentHistoryGap[];
};

/**
 * A month's cell before the coverage marks the months before the first document, after the last
 * one (a column that ends there) and the one in progress.
 */
export type RawImportSyncDocumentCell = {
  imported: boolean;
  document: ImportSyncDocumentRef | null;
  file_sin_movimientos: boolean;
};

function cellState(c: RawImportSyncDocumentCell): Exclude<ImportSyncDocumentCellState, "before_first" | "after_last" | "not_due"> {
  if (c.imported) {
    if (c.file_sin_movimientos) return "no_movements";
    return c.document ? "imported" : "imported_no_file";
  }
  return c.document ? "file_not_imported" : "missing";
}

/** The month neither has nor misses a document: drawn empty, counted in no year figure. */
function outsideColumn(state: ImportSyncDocumentCellState): boolean {
  return state === "before_first" || state === "after_last";
}

/** The last month a column that ends expects a document of, given the month of its last document; null: it runs on. */
export type ImportSyncColumnEnd = ((lastDocumentMonth: string) => string) | null;

/**
 * Marks the months before each column's first document, the months after the last one a column that
 * ends expects (`columnEnds[col]`, one per column), and the month in progress (`currentYm`) while it
 * has no document, and adds the rest up by year. A column that ends and has no document at all reads
 * like any column with none (every month `before_first`).
 */
export function buildImportSyncDocumentYears(
  months: string[],
  columnEnds: readonly ImportSyncColumnEnd[],
  rawCells: RawImportSyncDocumentCell[][],
  currentYm: string
): { cells: ImportSyncDocumentCell[][]; years: ImportSyncDocumentYear[] } {
  const columnCount = columnEnds.length;
  rawCells.forEach((row, rowIdx) => {
    if (row.length !== columnCount) {
      throw new Error(`import-sync coverage: month ${months[rowIdx]} has ${row.length} cells for ${columnCount} columns`);
    }
  });
  const holdsDocument = (row: number, col: number) => {
    const c = rawCells[row]![col]!;
    return c.imported || c.document != null;
  };
  // `months` is newest first: a column's first document is its LAST row holding one, its last
  // document the FIRST row holding one.
  const firstRow = Array.from({ length: columnCount }, (_, col) => {
    for (let row = months.length - 1; row >= 0; row -= 1) if (holdsDocument(row, col)) return row;
    return -1;
  });
  const lastExpected = columnEnds.map((end, col) => {
    const lastDocumentMonth = end && months.find((_, row) => holdsDocument(row, col));
    return end && lastDocumentMonth ? end(lastDocumentMonth) : null;
  });
  const cells = rawCells.map((row, rowIdx) =>
    row.map((c, col): ImportSyncDocumentCell => {
      if (rowIdx > firstRow[col]!) return { ...c, state: "before_first" };
      const last = lastExpected[col] ?? null;
      if (last != null && ymCompare(months[rowIdx]!, last) > 0) return { ...c, state: "after_last" };
      const state = cellState(c);
      return { ...c, state: state === "missing" && months[rowIdx] === currentYm ? "not_due" : state };
    })
  );
  const years: ImportSyncDocumentYear[] = [];
  months.forEach((ym, rowIdx) => {
    const year = Number(ym.slice(0, 4));
    let entry = years[years.length - 1];
    if (!entry || entry.year !== year) {
      entry = { year, month_indexes: [], columns: Array.from({ length: columnCount }, () => null), columns_counted: 0, columns_complete: 0, incomplete_columns: [] };
      years.push(entry);
    }
    entry.month_indexes.push(rowIdx);
    cells[rowIdx]!.forEach((c, col) => {
      if (outsideColumn(c.state)) return;
      const column = (entry.columns[col] ??= { counted: 0, imported: 0 });
      if (c.state === "not_due") return;
      column.counted += 1;
      if (c.imported) column.imported += 1;
    });
  });
  for (const y of years) {
    const counted = y.columns.filter((c): c is ImportSyncDocumentYearColumn => c != null && c.counted > 0);
    y.columns_counted = counted.length;
    y.columns_complete = counted.filter((c) => c.imported === c.counted).length;
    y.incomplete_columns = y.columns.flatMap((c, col) => (c != null && c.imported < c.counted ? [col] : []));
  }
  return { cells, years };
}

/**
 * Per column, where it ends. A card retired by its config (`cardNavRetired`): each of its columns
 * (CLP and USD alike) at its own last document. A card that stopped billing (`cardStoppedBilling`):
 * one month later while that month can still be reported late, since a card whose first statement
 * goes missing reads as stopped before that statement is due; then at its last document too. A
 * cartola column and any other card's run to the month in progress.
 */
export function importSyncColumnEnds(accounts: readonly ImportSyncDocumentAccount[], todayYmd: string): ImportSyncColumnEnd[] {
  return accounts.map((acc) => {
    if (acc.document_kind !== "cc_statement") return null;
    if (cardNavRetired(acc.account_id)) return (last) => last;
    if (!cardStoppedBilling(acc.account_id) && cardOwesNothingFrom(acc.account_id) == null) return null;
    return (last) => {
      const next = addCalendarMonths(last, 1);
      return documentLateIsRecent(acc.document_kind, next, todayYmd) ? next : last;
    };
  });
}

function buildMonthRangeDesc(currentYm: string, earliestYm: string | null): string[] {
  if (!earliestYm || ymCompare(earliestYm, currentYm) > 0) {
    return [currentYm];
  }
  const out: string[] = [];
  let cur = currentYm;
  for (let guard = 0; guard < 600; guard += 1) {
    out.push(cur);
    if (cur === earliestYm) break;
    cur = addCalendarMonths(cur, -1);
  }
  return out;
}

export type BuildImportSyncDocumentCoverageOpts = {
  /** When true (default), 500 if any imported PDF row lacks `period_to`. */
  validateCcMetadata?: boolean;
};

export function buildImportSyncDocumentCoveragePayload(
  opts?: BuildImportSyncDocumentCoverageOpts
): ImportSyncDocumentCoveragePayload {
  if (opts?.validateCcMetadata !== false) {
    assertCcStatementsHavePeriodTo();
    assertAllCcStatementPdfsResolvable();
  }
  const accounts = listImportSyncDocumentAccounts();
  const todayYmd = chileCalendarTodayYmd();
  const currentYm = monthKeyFromYmd(todayYmd);

  let earliestYm: string | null = null;
  const byAccount = accounts.map((acc) => {
    const filePaths = importSyncDocumentPathsByMonth(acc);
    const months = buildImportSyncDocumentMonths(acc);
    for (const ym of months) {
      if (earliestYm == null || ymCompare(ym, earliestYm) < 0) {
        earliestYm = ym;
      }
    }
    return { filePaths };
  });

  const monthList = buildMonthRangeDesc(currentYm, earliestYm);
  const rawCells = monthList.map((rowMonth) =>
    accounts.map((acc, accIdx) => {
      const filePath = byAccount[accIdx]?.filePaths.get(rowMonth) ?? null;
      const imported = hasImportSyncDocumentForMonth(acc, rowMonth);
      const file_sin_movimientos =
        acc.document_kind === "checking_cartola" ||
        acc.document_kind === "cuenta_vista_cartola"
          ? importSyncCartolaSinMovimientosForMonth({
              accountId: acc.account_id,
              documentKind: acc.document_kind,
              filePath,
            })
          : false;
      const document = filePath == null ? null : importSyncDocumentRef(acc, rowMonth, filePath);
      return { imported, document, file_sin_movimientos };
    })
  );

  const { cells, years } = buildImportSyncDocumentYears(
    monthList,
    importSyncColumnEnds(accounts, todayYmd),
    rawCells,
    currentYm
  );
  // A missing month between two statements on file is a history gap: its cell says what would fill it.
  const history_gaps: ImportSyncDocumentHistoryGap[] = [];
  accounts.forEach((acc, column) => {
    const gaps =
      acc.document_kind === "cc_statement"
        ? cardStatementGaps(acc.account_id).filter((g) => g.currency === (acc.cc_statement_currency ?? HOME_CURRENCY))
        : openBankHistoryGaps(acc.account_id).map((g) => ({ ...g, balances: { before: g.balance_before, after: g.balance_after, net: g.net } }));
    for (const g of gaps) {
      const index = history_gaps.length;
      history_gaps.push({
        column,
        first_missing_month: g.first_missing_month,
        last_missing_month: g.last_missing_month,
        from_day: g.from_day,
        to_day: g.to_day,
        currency: g.currency,
        ...("balances" in g ? { balance_before: g.balances.before, balance_after: g.balances.after, net: g.balances.net } : {}),
      });
      monthList.forEach((ym, row) => {
        const cell = cells[row]![column]!;
        if (ym >= g.first_missing_month && ym <= g.last_missing_month && cell.state === "missing") cell.history_gap = index;
      });
    }
  });
  return { months: monthList, accounts, cells, years, history_gaps };
}
