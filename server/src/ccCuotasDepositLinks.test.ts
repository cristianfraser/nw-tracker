import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setStatementLineCuotas } from "./ccInstallmentManual.js";
import { db } from "./db.js";
import { insertLoanPaymentRow, loanPaymentColumnsFromPaymentRow, upsertPropertyAppraisalUf } from "./deptoDividendosLedger.js";
import { DEPTO_PROPERTY_ACCOUNT_IMPORT_KEY } from "./deptoLedgerFromMovements.js";
import { MORTGAGE_ACCOUNT_IMPORT_KEY } from "./accountIdentityKeys.js";
import { syncExpenseLinksInPieces, syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync } from "./expenseLinkSync.js";
import { fixtureCardLine } from "./test/flowFixtures.js";
import { getVitestSantanderCcMasterAccountId } from "./test/vitestDbSeed.js";

const LINE_ID = 987_655_321;

const linkRows = () =>
  db
    .prepare(`SELECT * FROM flow_links ORDER BY flow_id, portion, piece_seq, kind, counterpart_flow_id, counterpart_entry_id`)
    .all()
    .map((r) => ({ ...(r as Record<string, unknown>), created_at: null }));

/** The mortgage payment on the day of the fixture card line, and the only one. */
const MORTGAGE_PAYMENT_CLP = 1_203_000;

/** A property, its loan, the pie and one cuota; returns the cleanup. */
function fixtureMortgage(): () => void {
  const undo: (() => void)[] = [];
  const account = (leaf: string, importKey: string) => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key)
           VALUES ((SELECT id FROM asset_groups WHERE slug = ?), 'Vitest cuotas mortgage', 'vitest', ?)`
        )
        .run(leaf, importKey).lastInsertRowid
    );
    undo.unshift(() => {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    });
    return id;
  };
  const propertyId = account("real_estate__property", DEPTO_PROPERTY_ACCOUNT_IMPORT_KEY);
  const loanId = account("liabilities__mortgage", MORTGAGE_ACCOUNT_IMPORT_KEY);
  const payment = (cuota: string, occurred_on: string, amount_clp: number, credito_restante_uf: number, parts: object) => {
    if (db.prepare(`INSERT OR IGNORE INTO uf_daily (date, clp_per_uf) VALUES (?, 40000)`).run(occurred_on).changes > 0) {
      undo.push(() => db.prepare(`DELETE FROM uf_daily WHERE date = ?`).run(occurred_on));
    }
    const movement = db
      .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, 'vitest')`)
      .run(propertyId, amount_clp, occurred_on);
    insertLoanPaymentRow({
      movement_id: Number(movement.lastInsertRowid),
      loan_account_id: loanId,
      leg: "property",
      origin: "import",
      ...loanPaymentColumnsFromPaymentRow({
        cuota,
        occurred_on,
        amount_clp,
        credito_restante_uf,
        min_uf: null,
        max_uf: null,
        amortizacion_clp: null,
        amortizacion_ext_clp: null,
        interes_clp: null,
        incendio_clp: null,
        desgravamen_clp: null,
        ...parts,
      }),
    });
  };
  upsertPropertyAppraisalUf(propertyId, "2026-08-03", 5400);
  payment("pie", "2026-08-03", 58_000_000, 3950, {});
  payment("1", "2026-09-03", MORTGAGE_PAYMENT_CLP, 3936, {
    amortizacion_clp: 561_400,
    interes_clp: 601_500,
    incendio_clp: 20_050,
    desgravamen_clp: 20_050,
  });
  return () => undo.forEach((f) => f());
}

const cuotaLinks = () => db.prepare(`SELECT 1 FROM flow_links WHERE kind = 'funded_deposit' AND depto_cuota = '1'`).all().length;

describe("a card line's cuotas and the deposit links", () => {
  let syncs = 0;
  let cleanup: (() => void) | null = null;
  let removeMortgage: () => void;

  /** Puts a line in 3 cuotas, then 6, then back; each step's syncs, the links checked against a full sync. */
  const syncsOfRoundTrip = (): number[] => {
    const accountId = getVitestSantanderCcMasterAccountId()!;
    return [3, 6, null].map((cuotas) => {
      syncs = 0;
      setStatementLineCuotas(accountId, LINE_ID, cuotas);
      const ran = syncs;
      const links = linkRows();
      syncExpenseLinksNow();
      expect(links).toEqual(linkRows());
      return ran;
    });
  };

  /** The line and, on cleanup, its flow: it has no parser id, so the next line would share its key. */
  const lineOf = (amountClp: number) => {
    const removeLine = fixtureCardLine(LINE_ID, amountClp);
    const { flow_id } = db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(LINE_ID) as { flow_id: number };
    return () => {
      const { flow_id: last } = db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(LINE_ID) as { flow_id: number };
      removeLine();
      db.prepare(`DELETE FROM flows WHERE id IN (?, ?)`).run(flow_id, last);
    };
  };

  beforeAll(() => {
    removeMortgage = fixtureMortgage();
    registerExpenseLinkSync(() => {
      syncs += 1;
      syncExpenseLinksNow();
    });
  });
  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });
  afterAll(() => {
    removeMortgage();
    registerExpenseLinkSync(syncExpenseLinksNow, syncExpenseLinksInPieces);
    syncExpenseLinksNow();
  });

  it("are not synced again for a purchase under every mortgage payment", () => {
    cleanup = lineOf(MORTGAGE_PAYMENT_CLP - 1);
    syncExpenseLinksNow();
    expect(cuotaLinks()).toBe(0);
    expect(syncsOfRoundTrip()).toEqual([0, 0, 0]);
  });

  it("are synced for a purchase that could be a mortgage payment", () => {
    cleanup = lineOf(MORTGAGE_PAYMENT_CLP);
    syncExpenseLinksNow();
    expect(cuotaLinks()).toBe(1);
    expect(syncsOfRoundTrip().every((n) => n >= 1)).toBe(true);
  });
});
