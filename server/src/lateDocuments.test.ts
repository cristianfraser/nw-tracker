import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { parseServerConfig } from "./config.js";
import { db } from "./db.js";
import {
  buildImportSyncDocumentYears,
  importSyncColumnEnds,
  type ImportSyncDocumentCell,
  type ImportSyncDocumentCellState,
  type ImportSyncDocumentCoveragePayload,
} from "./importSyncDocumentCoverage.js";
import { hasImportSyncDocumentForMonth } from "./importSyncDocumentFilePath.js";
import type { ImportSyncDocumentAccount } from "./importSyncDocumentTypes.js";
import {
  LATE_DOCUMENT_TITLE,
  documentCellStatesByConditionKey,
  documentLateOn,
  lateDocumentConditionKey,
  lateDocumentMessage,
  lateDocuments,
  nextLateDocumentCheckAtMs,
  notifyLateDocuments,
  resolveArrivedDocuments,
} from "./lateDocuments.js";

type Payload = Pick<ImportSyncDocumentCoveragePayload, "months" | "accounts" | "cells">;

function cell(state: ImportSyncDocumentCellState): ImportSyncDocumentCell {
  return { imported: false, document: null, state };
}

const checking: ImportSyncDocumentAccount = { account_id: 1, label: "Cuenta corriente", document_kind: "checking_cartola" };
const vista: ImportSyncDocumentAccount = { account_id: 2, label: "Cuenta vista", document_kind: "cuenta_vista_cartola" };
const cardClp: ImportSyncDocumentAccount = { account_id: 3, label: "Card", document_kind: "cc_statement", cc_statement_currency: "clp" };
const cardUsd: ImportSyncDocumentAccount = { account_id: 3, label: "Card", document_kind: "cc_statement", cc_statement_currency: "usd" };
const singleCard: ImportSyncDocumentAccount = { account_id: 4, label: "Other card", document_kind: "cc_statement" };

/** One column, `states` newest first from `newestMonth`. */
function column(acc: ImportSyncDocumentAccount, months: string[], states: ImportSyncDocumentCellState[]): Payload {
  return { months, accounts: [acc], cells: states.map((s) => [cell(s)]) };
}

const lateMonths = (p: Payload, today: string) => lateDocuments(p, today).map((d) => `${d.month}@${d.late_on}`);

describe("documentLateOn", () => {
  it("puts a cartola on the 25th and a statement on the 7th of the following month, across the year", () => {
    expect(documentLateOn("checking_cartola", "2026-09")).toBe("2026-10-25");
    expect(documentLateOn("cuenta_vista_cartola", "2026-12")).toBe("2027-01-25");
    expect(documentLateOn("cc_statement", "2026-12")).toBe("2027-01-07");
  });
});

describe("lateDocuments", () => {
  const one = (acc: ImportSyncDocumentAccount, month: string) => column(acc, [month], ["missing"]);

  it("a missing cartola is late from the 25th, not the 24th", () => {
    expect(lateMonths(one(checking, "2026-09"), "2026-10-24")).toEqual([]);
    expect(lateMonths(one(checking, "2026-09"), "2026-10-25")).toEqual(["2026-09@2026-10-25"]);
    expect(lateMonths(one(vista, "2026-09"), "2026-10-25")).toEqual(["2026-09@2026-10-25"]);
  });

  it("a missing statement is late from the 7th, not the 6th, across the year end", () => {
    expect(lateMonths(one(singleCard, "2026-12"), "2027-01-06")).toEqual([]);
    expect(lateMonths(one(singleCard, "2026-12"), "2027-01-07")).toEqual(["2026-12@2027-01-07"]);
  });

  it("notifies only late days at most 60 days back", () => {
    // 2026-09 cartola late on 2026-10-25: day 60 after is 2026-12-24.
    expect(lateMonths(one(checking, "2026-09"), "2026-12-24")).toEqual(["2026-09@2026-10-25"]);
    expect(lateMonths(one(checking, "2026-09"), "2026-12-25")).toEqual([]);
  });

  it("only `missing` is ever late", () => {
    const states: ImportSyncDocumentCellState[] = ["not_due", "after_last", "before_first", "imported_no_file", "imported", "no_movements", "file_not_imported"];
    for (const s of states) expect(lateMonths(column(checking, ["2026-09"], [s]), "2026-11-01")).toEqual([]);
  });

  it("keys a card's CLP and USD columns apart, and a one-column card as pesos", () => {
    const payload: Payload = {
      months: ["2026-11", "2026-10"],
      accounts: [cardClp, cardUsd, singleCard],
      cells: [
        [cell("not_due"), cell("not_due"), cell("not_due")],
        [cell("missing"), cell("missing"), cell("imported")],
      ],
    };
    const late = lateDocuments(payload, "2026-11-27");
    expect(late.map(({ account_id, document_kind, currency, month }) => ({ account_id, document_kind, currency, month }))).toEqual([
      { account_id: 3, document_kind: "cc_statement", currency: "clp", month: "2026-10" },
      { account_id: 3, document_kind: "cc_statement", currency: "usd", month: "2026-10" },
    ]);
    expect(late.map(lateDocumentMessage)).toEqual([
      "Card: the 2026-10 statement has not arrived (expected by 2026-11-07).",
      "Card USD: the 2026-10 statement has not arrived (expected by 2026-11-07).",
    ]);
    const single = lateDocuments(column(singleCard, ["2026-10"], ["missing"]), "2026-11-27");
    expect(single[0]!.currency).toBe("clp");
  });
});

describe("nextLateDocumentCheckAtMs", () => {
  // 2026-11-27 is in Chile summer time (UTC−3): 09:00 Chile = 12:00 UTC.
  const slot27 = Date.parse("2026-11-27T12:00:00Z");
  const slot28 = Date.parse("2026-11-28T12:00:00Z");
  it("waits for today's slot, catches a missed one up once, then goes to tomorrow", () => {
    const before = slot27 - 3_600_000;
    expect(nextLateDocumentCheckAtMs({ nowMs: before, todayYmd: "2026-11-27", lastRunYmd: "2026-11-26", earliestMs: 0 })).toBe(slot27);
    const after = slot27 + 3_600_000;
    expect(nextLateDocumentCheckAtMs({ nowMs: after, todayYmd: "2026-11-27", lastRunYmd: null, earliestMs: after + 600_000 })).toBe(after + 600_000);
    expect(nextLateDocumentCheckAtMs({ nowMs: after, todayYmd: "2026-11-27", lastRunYmd: "2026-11-27", earliestMs: 0 })).toBe(slot28);
  });
});

describe("notifyLateDocuments", () => {
  const LABEL = "Vitest late-doc card";
  let accountId = 0;
  beforeAll(() => {
    const groupId = (db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_ahorro_vivienda'`).get() as { id: number }).id;
    accountId = Number(
      db.prepare(`INSERT INTO accounts (name, asset_group_id, import_key) VALUES (?, ?, 'vitest:late-documents')`).run(LABEL, groupId).lastInsertRowid
    );
  });
  afterAll(() => {
    db.prepare(`DELETE FROM late_document_notifications WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM app_messages WHERE title = ? AND body LIKE ?`).run(LATE_DOCUMENT_TITLE, `${LABEL}%`);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
  });

  it("notifies a late pair once, however often the check runs", () => {
    const acc: ImportSyncDocumentAccount = { account_id: accountId, label: LABEL, document_kind: "cc_statement", cc_statement_currency: "usd" };
    const late = lateDocuments(column(acc, ["2026-10"], ["missing"]), "2026-11-27");
    expect(notifyLateDocuments(late)).toHaveLength(1);
    expect(notifyLateDocuments(late)).toHaveLength(0);
    const bodies = db
      .prepare(`SELECT body FROM app_messages WHERE kind = 'notification' AND title = ? AND body LIKE ?`)
      .all(LATE_DOCUMENT_TITLE, `${LABEL}%`) as { body: string }[];
    expect(bodies.map((b) => b.body)).toEqual([`${LABEL} USD: the 2026-10 statement has not arrived (expected by 2026-11-07).`]);
    expect(
      db.prepare(`SELECT document_kind, currency, month FROM late_document_notifications WHERE account_id = ?`).all(accountId)
    ).toEqual([{ document_kind: "cc_statement", currency: "usd", month: "2026-10" }]);
  });

  it("keeps the notification open while the month is missing and resolves it once the document is in", () => {
    const acc: ImportSyncDocumentAccount = { account_id: accountId, label: LABEL, document_kind: "cc_statement", cc_statement_currency: "usd" };
    const key = lateDocumentConditionKey({ account_id: accountId, document_kind: "cc_statement", currency: "usd", month: "2026-10" });
    notifyLateDocuments(lateDocuments(column(acc, ["2026-10"], ["missing"]), "2026-11-27"));
    const row = () =>
      db.prepare(`SELECT condition_key, resolved_at FROM app_messages WHERE condition_key = ?`).get(key) as {
        condition_key: string;
        resolved_at: string | null;
      };
    expect(row().resolved_at).toBeNull();
    // Still missing (now past the 60-day window too): stays open.
    resolveArrivedDocuments(documentCellStatesByConditionKey(column(acc, ["2026-10"], ["missing"])));
    expect(row().resolved_at).toBeNull();
    // The column left the matrix (or the month did): nothing says it arrived, so it stays open.
    resolveArrivedDocuments(documentCellStatesByConditionKey(column(acc, ["2026-09"], ["imported"])));
    resolveArrivedDocuments(documentCellStatesByConditionKey(column({ ...acc, cc_statement_currency: "clp" }, ["2026-10"], ["imported"])));
    expect(row().resolved_at).toBeNull();
    resolveArrivedDocuments(documentCellStatesByConditionKey(column(acc, ["2026-10"], ["imported"])));
    expect(row().resolved_at).not.toBeNull();
  });
});

describe("a card that stopped billing", () => {
  const KEY = "credit_card_master|santander|vitest-late-stopped";
  let cardId = 0;

  beforeAll(() => {
    const bucket = db.prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`).get() as { id: number };
    cardId = Number(
      db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · late stopped card', ?, ?)`).run(bucket.id, KEY, KEY).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer) VALUES (?, 21, 20, '0002', 'santander')`
    ).run(cardId);
  });
  afterEach(() => {
    vi.useRealTimers();
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(cardId);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(cardId);
    db.prepare(`DELETE FROM late_document_notifications WHERE account_id = ?`).run(cardId);
    db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE ?`).run(`late-document:${cardId}:%`);
    clearAggregationCache();
  });
  afterAll(() => {
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(cardId);
    clearAggregationCache();
  });

  function statement(sourcePdf: string, from: string, to: string, currency = "clp"): void {
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, currency)
       VALUES (?, 'A', ?, ?, ?, ?, '0002', ?)`
    ).run(cardId, sourcePdf, to, from, to, currency);
  }

  /** The card's columns as the matrix builds them (the statements on file and the rule that ends a column), on a day of 2026-11 or later. */
  function cardColumn(months: string[], today = "2026-11-10", currencies: (string | undefined)[] = [undefined]): Payload {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${today}T15:00:00Z`));
    clearAggregationCache();
    const accounts = currencies.map((c): ImportSyncDocumentAccount => ({
      account_id: cardId,
      label: "Vitest · late stopped card",
      document_kind: "cc_statement",
      ...(c ? { cc_statement_currency: c } : {}),
    }));
    const raw = months.map((ym) =>
      accounts.map((acc) => ({ imported: hasImportSyncDocumentForMonth(acc, ym), document: null, file_sin_movimientos: false }))
    );
    return { months, accounts, cells: buildImportSyncDocumentYears(months, importSyncColumnEnds(accounts, today), raw, today.slice(0, 7)).cells };
  }

  it("a dormant card expects no month after its last statement, and ends the conditions already open for them", () => {
    statement("2026-06-24 estado de cuenta tarjeta 0002.pdf", "25/05/2026", "24/06/2026");
    const months = ["2026-11", "2026-10", "2026-09", "2026-08", "2026-07", "2026-06"];
    const key = lateDocumentConditionKey({ account_id: cardId, document_kind: "cc_statement", currency: "clp", month: "2026-10" });
    // Raised before the card read as stopped.
    notifyLateDocuments(
      lateDocuments(column({ account_id: cardId, label: "Vitest · late stopped card", document_kind: "cc_statement" }, ["2026-10"], ["missing"]), "2026-11-10")
    );
    const payload = cardColumn(months);
    expect(cardStoppedBilling(cardId)).toBe(true);
    expect(payload.cells.map((r) => r[0]!.state)).toEqual(["after_last", "after_last", "after_last", "after_last", "after_last", "imported_no_file"]);
    expect(lateMonths(payload, "2026-11-10")).toEqual([]);
    expect(resolveArrivedDocuments(documentCellStatesByConditionKey(payload))).toBe(1);
    const row = db.prepare(`SELECT resolved_at FROM app_messages WHERE condition_key = ?`).get(key) as { resolved_at: string | null };
    expect(row.resolved_at).not.toBeNull();
  });

  it("the first month after the last statement is late even when the card reads as stopped, once per currency, and ages out", () => {
    statement("2026-09-24 estado de cuenta tarjeta 0002.pdf", "25/08/2026", "24/09/2026");
    statement("2026-09-24 estado de cuenta tarjeta usd 0002.pdf", "25/08/2026", "24/09/2026", "usd");
    const late = (months: string[], today: string) => {
      const payload = cardColumn(months, today, ["clp", "usd"]);
      expect(cardStoppedBilling(cardId)).toBe(true);
      return { payload, late: lateDocuments(payload, today) };
    };
    const first = late(["2026-11", "2026-10", "2026-09"], "2026-11-07");
    expect(first.late.map((d) => `${d.currency}:${d.month}`)).toEqual(["clp:2026-10", "usd:2026-10"]);
    expect(notifyLateDocuments(first.late)).toHaveLength(2);
    // November is never late, and October stays open to the end of the check's window.
    const last = late(["2027-01", "2026-12", "2026-11", "2026-10", "2026-09"], "2027-01-06");
    expect(last.late.map((d) => `${d.currency}:${d.month}`)).toEqual(["clp:2026-10", "usd:2026-10"]);
    expect(resolveArrivedDocuments(documentCellStatesByConditionKey(last.payload))).toBe(0);
    const after = late(["2027-01", "2026-12", "2026-11", "2026-10", "2026-09"], "2027-01-07");
    expect(after.late).toEqual([]);
    expect(resolveArrivedDocuments(documentCellStatesByConditionKey(after.payload))).toBe(2);
  });

  it("a month closed because the card read as stopped is raised again once the card bills", () => {
    statement("2026-08-24 estado de cuenta tarjeta 0002.pdf", "25/07/2026", "24/08/2026");
    const months = ["2026-11", "2026-10", "2026-09", "2026-08"];
    statement("import:web-paste|open|vitest", "21/10/2026", "20/11/2026");
    const notify = () => notifyLateDocuments(lateDocuments(cardColumn(months), "2026-11-10")).map((d) => d.month);
    expect(notify()).toEqual(["2026-10", "2026-09"]);
    // Paid off: its stored value ends at zero, which reads as stopped.
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2026-11-09', 0, 'clp')`).run(cardId);
    const stopped = cardColumn(months);
    expect(cardStoppedBilling(cardId)).toBe(true);
    expect(resolveArrivedDocuments(documentCellStatesByConditionKey(stopped))).toBe(1);
    expect(notify()).toEqual([]);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(cardId);
    expect(notify()).toEqual(["2026-10"]);
  });

  it("a card that still bills keeps its missed month late", () => {
    statement("2026-09-24 estado de cuenta tarjeta 0002.pdf", "25/08/2026", "24/09/2026");
    // October's statement never came; the bank's listing shows November's open bucket.
    statement("import:web-paste|open|vitest", "21/10/2026", "20/11/2026");
    const payload = cardColumn(["2026-11", "2026-10", "2026-09"]);
    expect(cardStoppedBilling(cardId)).toBe(false);
    expect(lateMonths(payload, "2026-11-10")).toEqual(["2026-10@2026-11-07"]);
  });
});

describe("lateDocumentCheck flag", () => {
  it("is on by default, off with background jobs off, never on the demo", () => {
    expect(parseServerConfig({}).lateDocumentCheck).toBe(true);
    expect(parseServerConfig({ BACKGROUND_JOBS_ENABLED: "0" }).lateDocumentCheck).toBe(false);
    expect(parseServerConfig({ DEMO_MODE: "1", LATE_DOCUMENT_CHECK_ENABLED: "1" }).lateDocumentCheck).toBe(false);
  });
});
