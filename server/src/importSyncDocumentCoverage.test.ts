import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ImportSyncDocumentRef } from "nw-tracker-contracts/dto/sync";
import { db } from "./db.js";
import {
  matrixMonthForCartolaPeriodMonth,
  matrixMonthForCcStatement,
} from "./importSyncDocumentMonth.js";
import {
  buildImportSyncDocumentCoveragePayload,
  buildImportSyncDocumentYears,
  importSyncColumnEnds,
} from "./importSyncDocumentCoverage.js";
import {
  CcStatementPdfPathError,
  ccStatementCoverageCurrencies,
  ccStatementRowCurrency,
  hasImportSyncDocumentForMonth,
} from "./importSyncDocumentFilePath.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";

function coveragePayload() {
  try {
    return buildImportSyncDocumentCoveragePayload({ validateCcMetadata: false });
  } catch (e) {
    if (e instanceof CcStatementPdfPathError) return null;
    throw e;
  }
}
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";

/**
 * Coverage looks for each document on disk. The test database is synthetic, so the folders (and
 * the parsed-cartola JSON folder, left empty) are pointed at a temporary directory holding an
 * empty file for every cartola it imported — never at the real `cfraser/`, whose files belong to
 * another database.
 */
const DOCUMENT_DIR_ENV = [
  "CFRASER_PDFS_DIR",
  "CFRASER_CHECKING_CARTOLAS_DIR",
  "CFRASER_CHECKING_CARTOLA_PDFS_DIR",
  "CFRASER_CUENTA_VISTA_PDFS_DIR",
  "CFRASER_CARTOLA_PARSED_JSON_DIR",
] as const;
let documentRoot: string | null = null;

/** A blank one-page PDF, so the coverage's `pdftotext` peek reads it without complaint. */
function blankPdf(): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) body += `${String(o).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}
const savedEnv = new Map<string, string | undefined>();

beforeAll(() => {
  documentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nw-import-sync-coverage-"));
  for (const key of DOCUMENT_DIR_ENV) {
    savedEnv.set(key, process.env[key]);
    const dir = path.join(documentRoot, key);
    fs.mkdirSync(dir);
    process.env[key] = dir;
  }
  const pdf = blankPdf();
  const rows = db
    .prepare(`SELECT DISTINCT source_file FROM checking_cartola_imports`)
    .all() as { source_file: string }[];
  for (const { source_file } of rows) {
    if (!source_file || source_file.startsWith("screenshot:")) continue;
    for (const key of ["CFRASER_CHECKING_CARTOLA_PDFS_DIR", "CFRASER_CUENTA_VISTA_PDFS_DIR"]) {
      fs.writeFileSync(path.join(process.env[key]!, path.basename(source_file)), pdf);
    }
  }
});

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (documentRoot) fs.rmSync(documentRoot, { recursive: true, force: true });
});

describe("importSyncDocumentCoverage", () => {
  it("returns matrix shape consistent with months and accounts", () => {
    const payload = coveragePayload();
    if (!payload) return;
    expect(payload.months.length).toBeGreaterThan(0);
    expect(payload.accounts.length).toBeGreaterThan(0);
    expect(payload.cells.length).toBe(payload.months.length);
    for (const row of payload.cells) {
      expect(row.length).toBe(payload.accounts.length);
    }
    const currentYm = monthKeyFromYmd(chileCalendarTodayYmd());
    expect(payload.months[0]).toBe(currentYm);
  }, 20_000);

  it("cartola check uses period_month exactly", () => {
    const checkingId = cartolaCashAccountIdOptional("cuenta_corriente");
    if (checkingId == null) return;

    const row = db
      .prepare(
        `SELECT period_month FROM checking_cartola_imports WHERE account_id = ? ORDER BY period_month DESC LIMIT 1`
      )
      .get(checkingId) as { period_month: string } | undefined;
    if (!row) return;

    const acc = { account_id: checkingId, label: "", document_kind: "checking_cartola" as const };
    expect(hasImportSyncDocumentForMonth(acc, row.period_month)).toBe(true);
  });

  it("emits one column per statement currency of each card, its frame first", () => {
    const payload = coveragePayload();
    if (!payload) return;
    for (const accountId of listCreditCardMasterAccountIds()) {
      const cols = payload.accounts.filter((a) => a.account_id === accountId);
      const currencies = ccStatementCoverageCurrencies(accountId, cardBillingCurrency(accountId));
      if (currencies.length > 1 || (currencies.length === 1 && currencies[0] !== "clp")) {
        expect(cols.map((c) => c.cc_statement_currency)).toEqual(currencies);
      } else {
        expect(cols).toHaveLength(1);
        expect(cols[0]?.cc_statement_currency).toBeUndefined();
      }
    }
  }, 20_000);

  it("links source_file for the same row_month as period_month / period_to", () => {
    const payload = coveragePayload();
    if (!payload) return;
    let cartolaCellsMatched = 0;
    for (let mi = 0; mi < payload.months.length; mi += 1) {
      const rowMonth = payload.months[mi]!;
      for (let ai = 0; ai < payload.accounts.length; ai += 1) {
        const cell = payload.cells[mi]?.[ai];
        if (!cell?.imported || !cell.document) continue;
        const acc = payload.accounts[ai]!;
        expect(hasImportSyncDocumentForMonth(acc, rowMonth)).toBe(true);
        const base = cell.document.file_name;
        if (acc.document_kind === "cc_statement") {
          const rows = db
            .prepare(
              `SELECT source_pdf, source_kind, period_to, currency, layout FROM cc_statements WHERE account_id = ?`
            )
            .all(acc.account_id) as {
              source_pdf: string;
              source_kind: string;
              period_to: string | null;
              currency: string;
              layout?: string | null;
            }[];
          const row = rows.find((r) => {
            if (matrixMonthForCcStatement(r) !== rowMonth) return false;
            return acc.cc_statement_currency == null || ccStatementRowCurrency(r) === acc.cc_statement_currency;
          });
          expect(row).toBeDefined();
          expect(matrixMonthForCcStatement(row!)).toBe(rowMonth);
        } else {
          const row = db
            .prepare(
              `SELECT period_month, source_file FROM checking_cartola_imports
               WHERE account_id = ? AND period_month = ?`
            )
            .get(acc.account_id, rowMonth) as
            | { period_month: string; source_file: string }
            | undefined;
          if (row) {
            // Synthetic registry rows (screenshot:/web-paste imports) don't reference a
            // document on disk — coverage cells for them can't be matched by basename.
            if (row.source_file.startsWith("screenshot:")) continue;
            expect(path.basename(row.source_file)).toBe(base);
            expect(matrixMonthForCartolaPeriodMonth(row.period_month)).toBe(rowMonth);
            cartolaCellsMatched += 1;
          } else {
            expect(cell.imported).toBe(true);
          }
        }
      }
    }
    expect(cartolaCellsMatched).toBeGreaterThan(0);
  }, 20_000);
});

describe("buildImportSyncDocumentYears", () => {
  const atLast = (month: string) => month;
  /** A cell whose month has `fileName` on disk (null: none). */
  const document = (fileName: string | null): ImportSyncDocumentRef | null =>
    fileName == null
      ? null
      : { file_name: fileName, preview_kind: "pdf", view_href: `/synthetic/${fileName}`, download_href: `/synthetic/${fileName}?download=1`, sheet_href: null };
  const cell = (imported: boolean, fileName: string | null = null, file_sin_movimientos = false) => ({ imported, document: document(fileName), file_sin_movimientos });

  it("leaves the months before a column's first document out and adds each year up", () => {
    // Newest first. Column 0 starts in 2030-11; column 1 has a hole in 2031-01 and a file never imported.
    const months = ["2031-02", "2031-01", "2030-12", "2030-11", "2030-10"];
    const { cells, years } = buildImportSyncDocumentYears(months, [null, null], [
      [cell(false), cell(false, "b-2031-02.pdf")],
      [cell(true, "a-2031-01.pdf"), cell(false)],
      [cell(true), cell(true, "b-2030-12.pdf", true)],
      [cell(true, "a-2030-11.pdf"), cell(true, "b-2030-11.pdf")],
      [cell(false), cell(true, "b-2030-10.pdf")],
    ], "2031-03");
    expect(cells.map((row) => row.map((c) => c.state))).toEqual([
      ["missing", "file_not_imported"],
      ["imported", "missing"],
      ["imported_no_file", "no_movements"],
      ["imported", "imported"],
      ["before_first", "imported"],
    ]);
    expect(years).toEqual([
      { year: 2031, month_indexes: [0, 1], columns: [{ counted: 2, imported: 1 }, { counted: 2, imported: 0 }], columns_counted: 2, columns_complete: 0, incomplete_columns: [0, 1] },
      { year: 2030, month_indexes: [2, 3, 4], columns: [{ counted: 2, imported: 2 }, { counted: 3, imported: 3 }], columns_counted: 2, columns_complete: 2, incomplete_columns: [] },
    ]);
  });

  it("does not count the month in progress while its document is not there", () => {
    // Column 0 has nothing for the current month yet; column 1's statement already arrived.
    const { cells, years } = buildImportSyncDocumentYears(
      ["2031-02", "2031-01"],
      [null, null],
      [
        [cell(false), cell(true, "b-2031-02.pdf")],
        [cell(true, "a-2031-01.pdf"), cell(true, "b-2031-01.pdf")],
      ],
      "2031-02"
    );
    expect(cells[0]!.map((c) => c.state)).toEqual(["not_due", "imported"]);
    expect(years).toEqual([
      { year: 2031, month_indexes: [0, 1], columns: [{ counted: 1, imported: 1 }, { counted: 2, imported: 2 }], columns_counted: 2, columns_complete: 2, incomplete_columns: [] },
    ]);
  });

  it("keeps a year whose only month is the one in progress, with nothing due", () => {
    // January: neither column has its document yet; both have documents in earlier years.
    const { cells, years } = buildImportSyncDocumentYears(
      ["2031-01", "2030-12"],
      [null, null],
      [
        [cell(false), cell(false)],
        [cell(true, "a-2030-12.pdf"), cell(true, "b-2030-12.pdf")],
      ],
      "2031-01"
    );
    expect(cells[0]!.map((c) => c.state)).toEqual(["not_due", "not_due"]);
    expect(years[0]).toEqual({
      year: 2031,
      month_indexes: [0],
      columns: [{ counted: 0, imported: 0 }, { counted: 0, imported: 0 }],
      columns_counted: 0,
      columns_complete: 0,
      incomplete_columns: [],
    });
  });

  it("reads a cartola with no movements that was never imported as not imported", () => {
    const { cells } = buildImportSyncDocumentYears(
      ["2031-01"],
      [null],
      [[cell(false, "a-2031-01.pdf", true)]],
      "2031-02"
    );
    expect(cells[0]![0]!.state).toBe("file_not_imported");
  });

  it("gives a column with no document at all no counted month", () => {
    const { cells, years } = buildImportSyncDocumentYears(["2031-01"], [null], [[cell(false)]], "2031-01");
    expect(cells[0]![0]!.state).toBe("before_first");
    expect(years).toEqual([{ year: 2031, month_indexes: [0], columns: [null], columns_counted: 0, columns_complete: 0, incomplete_columns: [] }]);
  });

  it("ends a column that ends at its last document there: later months are empty and counted nowhere", () => {
    // Column 0 (a retired card) has its last document in 2030-11, a hole in 2030-10 and its first in
    // 2030-09; column 1 runs on. Newest first.
    const months = ["2031-02", "2031-01", "2030-12", "2030-11", "2030-10", "2030-09", "2030-08"];
    const { cells, years } = buildImportSyncDocumentYears(months, [atLast, null], [
      [cell(false), cell(false)],
      [cell(false), cell(true, "b-2031-01.pdf")],
      [cell(false), cell(false)],
      [cell(false, "a-2030-11.pdf"), cell(true, "b-2030-11.pdf")],
      [cell(false), cell(true, "b-2030-10.pdf")],
      [cell(true, "a-2030-09.pdf"), cell(true, "b-2030-09.pdf")],
      [cell(false), cell(true, "b-2030-08.pdf")],
    ], "2031-02");
    expect(cells.map((row) => row.map((c) => c.state))).toEqual([
      ["after_last", "not_due"],
      ["after_last", "imported"],
      ["after_last", "missing"],
      ["file_not_imported", "imported"],
      ["missing", "imported"],
      ["imported", "imported"],
      ["before_first", "imported"],
    ]);
    expect(years).toEqual([
      // 2031 is wholly after column 0's last document: null, like a year before its first.
      { year: 2031, month_indexes: [0, 1], columns: [null, { counted: 1, imported: 1 }], columns_counted: 1, columns_complete: 1, incomplete_columns: [] },
      { year: 2030, month_indexes: [2, 3, 4, 5, 6], columns: [{ counted: 3, imported: 1 }, { counted: 5, imported: 4 }], columns_counted: 2, columns_complete: 0, incomplete_columns: [0, 1] },
    ]);
  });

  it("ends each column of a retired card at its own last document, and not at all when it is the month in progress", () => {
    // One card's CLP column (last document 2031-01) and USD column (last 2030-12); then a column
    // whose last document is the month in progress; then one with no document at all.
    const { cells, years } = buildImportSyncDocumentYears(
      ["2031-02", "2031-01", "2030-12"],
      [atLast, atLast, atLast, atLast],
      [
        [cell(false), cell(false), cell(true, "c-2031-02.pdf"), cell(false)],
        [cell(true, "clp-2031-01.pdf"), cell(false), cell(false), cell(false)],
        [cell(true, "clp-2030-12.pdf"), cell(true, "usd-2030-12.pdf"), cell(true, "c-2030-12.pdf"), cell(false)],
      ],
      "2031-02"
    );
    expect(cells.map((row) => row.map((c) => c.state))).toEqual([
      ["after_last", "after_last", "imported", "before_first"],
      ["imported", "after_last", "missing", "before_first"],
      ["imported", "imported", "imported", "before_first"],
    ]);
    expect(years[0]).toEqual({
      year: 2031,
      month_indexes: [0, 1],
      columns: [{ counted: 1, imported: 1 }, null, { counted: 2, imported: 1 }, null],
      columns_counted: 2,
      columns_complete: 1,
      incomplete_columns: [2],
    });
  });
});

describe("importSyncColumnEnds", () => {
  const IMPORT_KEY = "credit_card_master|santander|vitest-coverage-retired";
  let accountId = 0;

  beforeAll(() => {
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · coverage · retired card', ?, ?)`)
        .run(bucket.id, IMPORT_KEY, IMPORT_KEY).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer, nav_retired)
       VALUES (?, 21, 20, '0001', 'santander', 1)`
    ).run(accountId);
  });

  afterAll(() => {
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
  });

  it("ends both columns of a card whose config retires it, and no cartola column", () => {
    const card = { account_id: accountId, label: "", document_kind: "cc_statement" as const };
    expect(
      importSyncColumnEnds(
        [
          { account_id: accountId, label: "", document_kind: "checking_cartola" },
          { ...card, cc_statement_currency: "clp" },
          { ...card, cc_statement_currency: "usd" },
        ],
        "2031-02-10"
      ).map((end) => end?.("2031-01") ?? null)
    ).toEqual([null, "2031-01", "2031-01"]);
    db.prepare(`UPDATE credit_card_account_config SET nav_retired = 0 WHERE account_id = ?`).run(accountId);
    expect(importSyncColumnEnds([card], "2031-02-10")).toEqual([null]);
  });
});
