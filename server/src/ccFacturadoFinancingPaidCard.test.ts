import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertLines } from "./cards/lineWrites.js";
import type { CcListingParseResult } from "./ccWebPasteParse.js";
import { snapshotCardDerivedTables } from "./test/snapshotTables.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import {
  applyFacturadoFinancingLinks,
  planFacturadoFinancingLinks,
  type FacturadoFinancingMatch,
} from "./ccFacturadoFinancingAuto.js";
import { deleteCcFacturadoFinancingLink, listCcFacturadoFinancingLinks } from "./ccFacturadoFinancingLinksDb.js";
import { resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { deleteFlowCategory } from "./flows/flowCategories.js";
import { ensureFlowForKey } from "./flows/flowIdentity.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { accountIdsUnderCheckingAccounts } from "./movementBalanceCashAccounts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * A card whose issuer names no payment places (Santander) paid with purchases on another card: the
 * paid card's own PAGO of the whole facturado, one no account paid, is the proof.
 */

const plantFinancingPayment = (accountId: number, parsed: CcListingParseResult) => {
  insertLines(accountId, parsed, "cc_financing_payment");
};

const restoreDerivedCardState = snapshotCardDerivedTables();
afterAll(() => restoreDerivedCardState());

const TAG = "vitest-fin-paidcard";
/** Far from real data, and inside the years the date readers accept. */
const YEAR = "2038";
let paid = 0;
let paying = 0;
let checking = 0;
const movementIds: number[] = [];

function master(importKeyLike: string): number {
  const row = db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ? ORDER BY id LIMIT 1`).get(importKeyLike) as
    | { id: number }
    | undefined;
  return row?.id ?? 0;
}

/** The paid card's closed facturado of `ym`: closed the 26th, due the 10th of the next month. */
function facturado(ym: string, amount: number): void {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  db.prepare(
    `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, pay_by, currency, monto_facturado_minor)
     VALUES (?, 'A', ?, ?, ?, 'clp', ?)`
  ).run(paid, `${TAG}|${ym}.pdf`, `26/${String(m).padStart(2, "0")}/${y}`, `10/${String(nm).padStart(2, "0")}/${ny}`, amount);
}

/** A line on a synthetic statement of its own on `account`: a purchase, or a payment (negative). */
function line(account: number, key: string, ddmmyyyy: string, merchant: string, amount: number): number {
  const stmt = db
    .prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, currency) VALUES (?, 'A', ?, ?, 'clp')`)
    .run(account, `${TAG}|line-${key}.pdf`, ddmmyyyy);
  const id = Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, kind,
                                         dedupe_key, parser_row_id, raw_line)
         VALUES (?, ?, ?, ?, 'clp', 0, ?, ?, ?, ?)`
      )
      .run(
        stmt.lastInsertRowid,
        ddmmyyyy,
        merchant,
        toMinorIn(amount, "clp"),
        amount < 0 ? "card_payment" : "card_purchase",
        `${TAG}|${key}`,
        `${TAG}|${key}`,
        `${ddmmyyyy} ${merchant} ${amount}`
      ).lastInsertRowid
  );
  ensureFlowForKey(resolveCcExpensePurchaseKey(id));
  return id;
}

function cleanup(): void {
  for (const l of listCcFacturadoFinancingLinks()) {
    if (l.financed_account_id === paid && l.financed_billing_month.startsWith(YEAR)) deleteCcFacturadoFinancingLink(l.id);
  }
  for (const r of db
    .prepare(`SELECT l.id, s.account_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.source_pdf LIKE ?`)
    .all(`${TAG}|line-%`) as { id: number; account_id: number }[]) {
    deleteFlowCategory(r.account_id, resolveCcExpensePurchaseKey(r.id));
  }
  db.prepare(`DELETE FROM cc_statements WHERE source_pdf LIKE ?`).run(`${TAG}|%`);
  if (movementIds.length > 0) deleteMovements(movementIds.splice(0));
}

const forMonth = (ym: string) => (m: { financed_account_id: number; financed_billing_month: string }) =>
  m.financed_account_id === paid && m.financed_billing_month === ym;

describe("a facturado another card paid, proved by the paid card's own payment", () => {
  const ids: Record<string, number> = {};
  let matches: FacturadoFinancingMatch[] = [];
  let ambiguous: { financed_account_id: number; financed_billing_month: string; reason: string }[] = [];

  beforeAll(() => {
    paid = master("credit_card_master|santander|%");
    paying = master("credit_card_master|bci|%");
    checking = accountIdsUnderCheckingAccounts()[0] ?? 0;
    if (!paid || !paying || !checking) return;
    cleanup();

    // 2038-01: paid through a gateway, one charge; the paid card shows the PAGO two days later.
    facturado("2038-01", 912_345);
    ids.gateway = line(paying, "gw", "03/02/2038", "SERVIPAG PAGO CUENTAS", 912_345);
    line(paid, "gw-pago", "05/02/2038", "PAGO", -912_345);

    // 2038-02: two charges the same day add up to it.
    facturado("2038-02", 1_100_000);
    ids.pairA = line(paying, "pa", "04/03/2038", "KHIPU PAGO", 600_000);
    ids.pairB = line(paying, "pb", "04/03/2038", "KHIPU PAGO", 500_000);
    line(paying, "pc", "04/03/2038", "UNRELATED SHOP", 45_990);
    line(paid, "pair-pago", "04/03/2038", "PAGO", -1_100_000);

    // 2038-03: a purchase of the facturado's pesos, but no PAGO on the paid card: nothing proves it.
    facturado("2038-03", 733_000);
    line(paying, "nopago", "03/04/2038", "FALABELLA", 733_000);

    // 2038-04: the PAGO a checking debit could have paid is no proof.
    facturado("2038-04", 644_000);
    line(paying, "chk", "03/05/2038", "SERVIPAG", 644_000);
    line(paid, "chk-pago", "04/05/2038", "PAGO", -644_000);
    movementIds.push(insertMovement({ accountId: checking, amount: -644_000, currency: "clp", occurredOn: "2038-05-04", note: "Traspaso a T. Crédito", evidence: APP_EVIDENCE }));

    // 2038-05: a charge outside the window around its PAGO is not that payment.
    facturado("2038-05", 555_000);
    line(paying, "far", "20/06/2038", "SERVIPAG", 555_000);
    line(paid, "far-pago", "02/06/2038", "PAGO", -555_000);

    const p = planFacturadoFinancingLinks();
    matches = p.matches.filter((m) => m.financed_account_id === paid);
    ambiguous = p.ambiguous.filter((m) => m.financed_account_id === paid);
  });

  afterAll(cleanup);

  const lineIds = (m: FacturadoFinancingMatch | undefined) =>
    (m?.payments ?? []).map((p) => (p.kind === "plan" ? `plan:${p.plan_id}` : `line:${p.line_id}`)).sort();

  it("matches one charge through a gateway, whatever its merchant, with the PAGO on file", () => {
    if (!paid || !paying || !checking) return;
    const m = matches.find(forMonth("2038-01"));
    expect(m).toMatchObject({ proof: "paid_card_payment", paid_on: "2038-02-03", status: "complete", payment_on_file: true });
    expect(lineIds(m)).toEqual([`line:${ids.gateway}`]);
  });

  it("matches the day's combination that adds up to the facturado", () => {
    if (!paid || !paying || !checking) return;
    const m = matches.find(forMonth("2038-02"));
    expect(m?.proof).toBe("paid_card_payment");
    expect(lineIds(m)).toEqual([`line:${ids.pairA}`, `line:${ids.pairB}`].sort());
  });

  it("takes nothing without the paid card's PAGO, nor when a checking debit could have paid it", () => {
    if (!paid || !paying || !checking) return;
    for (const ym of ["2038-03", "2038-04", "2038-05"]) {
      expect(matches.find(forMonth(ym))).toBeUndefined();
      expect(ambiguous.find(forMonth(ym))).toBeUndefined();
    }
  });

  it("records the payment and plants no PAGO", () => {
    if (!paid || !paying || !checking) return;
    const result = applyFacturadoFinancingLinks(plantFinancingPayment);
    expect(result?.links_created.filter((l) => l.financed_account_id === paid).map((l) => l.financed_billing_month).sort()).toEqual([
      "2038-01",
      "2038-02",
    ]);
    expect(result?.payments_planted.filter((p) => p.financed_account_id === paid)).toEqual([]);
    const record = listCcFacturadoFinancingLinks().find(
      (l) => l.financed_account_id === paid && l.financed_billing_month === "2038-01"
    );
    expect(record?.charges?.map((c) => c.amount)).toEqual([912_345]);
    // Recorded once: the next pass finds nothing new for these months.
    expect(planFacturadoFinancingLinks().matches.filter(forMonth("2038-01"))).toEqual([]);
  });
});
