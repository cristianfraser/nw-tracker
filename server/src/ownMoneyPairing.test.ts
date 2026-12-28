/** What a document replay counts of the owner's own money. Synthetic accounts in 1812 beside the generated person, each case rolled back. */
import { expect, it } from "vitest";
import { settleAccountEarlyHistory } from "./accountEarlyHistorySettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { accountKinds } from "./accountKindNames.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { ownMoneyPairing } from "./ownMoneyPairing.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { createTempCardMaster } from "./test/tempCardMaster.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

let seq = 0;
const TO_VISTA = "Traspaso Internet a Cuenta Vista";

function account(slug: string): number {
  const key = `import:panel|vitest-own-money-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(slug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, key, key, key).lastInsertRowid);
}

/** Two checking accounts of one bank, so that its own traspaso print on one can only mean the other. */
function checkingPair(): { bank: number; vista: number } {
  const pair = { bank: account("cash_eqs__cuenta_corriente"), vista: account("cash_eqs__cuenta_vista") };
  const number = db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'vitest-bank', ?, 'clp')`);
  number.run(pair.bank, "900000016");
  number.run(pair.vista, "900000017");
  return pair;
}

function line(accountId: number, day: string, amount: number, text = "Cargo"): number {
  return insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: `import:cartola|${day.slice(0, 7)}|Principal|${text}|on:${day}|amt:${amount}|idx:${++seq}`, evidence: APP_EVIDENCE });
}
const row = (accountId: number, day: string, amount: number, flowKind: string | null = null) =>
  insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: `vitest-own-money ${++seq}`, flowKind, evidence: APP_EVIDENCE });
const transfer = (fromAccountId: number, toAccountId: number, day: string, amount: number, flowKind: string | null = null) =>
  insertMovement({ fromAccountId, toAccountId, amount, currency: "clp", occurredOn: day, note: `vitest-own-money ${++seq}`, flowKind, evidence: APP_EVIDENCE });
const cartola = (accountId: number, month: string) =>
  db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file) VALUES (?, ?, ?)`).run(accountId, month, `vitest-own-money-${++seq}.xlsx`);

function counts(): Record<string, number> {
  stateListingFactsOfFixtures();
  clearAggregationCache();
  return Object.fromEntries(
    Object.entries(ownMoneyPairing(accountKinds(db))).flatMap(([family, { unpaired, ...rest }]) =>
      Object.entries({ ...rest, ...unpaired }).map(([state, n]) => [`${family} ${state}`, n] as const)
    )
  );
}

/** What `write` adds to the counts of the generated person. */
function adds(write: () => void): Record<string, number> {
  try {
    return rolledBack(() => {
      const before = counts();
      write();
      return Object.fromEntries(Object.entries(counts()).flatMap(([k, n]) => (n === (before[k] ?? 0) ? [] : [[k, n - (before[k] ?? 0)]])));
    });
  } finally {
    clearAggregationCache();
  }
}

it("counts one transfer or a linked row as paired, and a row whose pesos a free checking line has as a person's", () => {
  expect(
    adds(() => {
      const { bank, vista } = checkingPair();
      const [deposits, savings, fund, card] = [account("cash_eqs__dap"), account("cash_eqs__cuenta_ahorro_vivienda"), account("brokerage_acciones"), account("credit_cards__credit_card")];
      transfer(bank, deposits, "1812-01-02", 500);
      transfer(bank, vista, "1812-01-03", 501);
      transfer(bank, card, "1812-01-04", 502, "pago_tarjeta");
      const [out, inn] = [line(bank, "1812-01-10", -503), row(fund, "1812-01-10", 503)];
      db.prepare(
        `INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source) VALUES (?, 'funded_deposit', ?, ?, 503, 0, 'manual')`
      ).run(movementFlowId(out), movementFlowId(inn), bank);
      row(deposits, "1812-02-03", 600);
      line(bank, "1812-02-03", -600);
      // Renewed the same day: no money moved.
      row(deposits, "1812-05-04", -800);
      row(deposits, "1812-05-04", 800);
      // Its line is one of the same month. One a person said someone else paid in expects none.
      row(savings, "1812-10-31", 80, "deposit");
      line(bank, "1812-10-05", -80);
      const outside = row(savings, "1812-10-31", 80, "deposit");
      db.prepare(`INSERT INTO flow_income_overrides (flow_id, is_excluded, force_include) VALUES (?, 0, 1)`).run(movementFlowId(outside));
    })
  ).toEqual({
    "term_deposit_openings paired": 1,
    "between_checking_accounts paired": 1,
    "card_payments paired": 1,
    "broker_deposits paired": 1,
    "term_deposit_openings for_a_person": 1,
    "savings_deposits for_a_person": 1,
  });
});

it("a line a person linked to a bill may have paid no deposit; one the app linked still may", () => {
  const waiting = (source: "auto" | "manual") =>
    adds(() => {
      const [bank, fund] = [account("cash_eqs__cuenta_corriente"), account("brokerage_acciones")];
      row(fund, "1812-06-10", 700);
      const entry = db.prepare(`INSERT INTO expense_entries (amount_minor, currency, spent_on, category) VALUES (700, 'clp', '1812-06-10', 'rent')`).run().lastInsertRowid;
      db.prepare(`INSERT INTO flow_links (flow_id, kind, counterpart_entry_id, link_source) VALUES (?, 'bill', ?, ?)`).run(movementFlowId(line(bank, "1812-06-10", -700)), entry, source);
    })["broker_deposits for_a_person"] ?? 0;
  expect([waiting("auto"), waiting("manual")]).toEqual([1, 0]);
});

it("counts a line that names an own account exactly when the app lists it", () => {
  const listed = () => oneSidedOwnTransfers().length;
  rolledBack(() => {
    const before = listed();
    const { bank } = checkingPair();
    line(bank, "1812-06-05", -700, TO_VISTA);
    stateListingFactsOfFixtures();
    clearAggregationCache();
    expect(listed() - before).toBe(1);
  });
  clearAggregationCache();
  const one = (prepare: (vista: number) => void) =>
    adds(() => {
      const { bank, vista } = checkingPair();
      line(bank, "1812-06-05", -700, TO_VISTA);
      prepare(vista);
    });
  // No statement of the other account at all, or none of those days and no gap the app states.
  expect(one(() => {})).toEqual({ "between_checking_accounts other_side_not_covered": 1 });
  expect(one((vista) => ["1812-05", "1812-07"].forEach((m) => cartola(vista, m)))).toEqual({ "between_checking_accounts other_side_not_covered": 1 });
  // Before the first one: explained once the app marks the account.
  expect(one((vista) => void cartola(vista, "1812-07"))).toEqual({ "between_checking_accounts other_side_not_covered": 1 });
  expect(
    one((vista) => {
      cartola(vista, "1812-07");
      stateListingFactsOfFixtures();
      clearAggregationCache();
      settleAccountEarlyHistory();
    })
  ).toEqual({ "between_checking_accounts other_side_history_missing": 1 });
  expect(one((vista) => void cartola(vista, "1812-05"))).toEqual({ "between_checking_accounts other_side_not_stated_yet": 1 });
  expect(one((vista) => void cartola(vista, "1812-06"))).toEqual({ "between_checking_accounts both_sides_on_file": 1 });
});

it("tells a line that names an own account the app does not hold", () => {
  expect(
    adds(() => {
      db.prepare(`DELETE FROM owner_identity`).run();
      db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', '111111111')`).run();
      const { bank } = checkingPair();
      const sent = line(bank, "1812-06-06", -701, "0111111111 Transf.");
      db.prepare(
        `INSERT INTO bank_transfer_notices (message_id, issuer, sent_at_chile, subject, kind, notice_date, amount, scheduled, from_account_number, to_rut, to_account_number)
         VALUES ('<vitest-own-money@test>', 'santander', '1812-06-06 10:00', 'Transferencia', 'outgoing', '1812-06-06', 701, 0, '900000016', '111111111', '900000099')`
      ).run();
      db.prepare(`INSERT INTO movement_transfer_notices (movement_id, account_id, message_id) VALUES (?, ?, '<vitest-own-money@test>')`).run(sent, bank);
    })
  ).toEqual({ "between_checking_accounts other_account_not_held": 1 });
});

it("counts a card payment with no card line, and no payment of the overdraft line", () => {
  expect(
    adds(() => {
      const { bank } = checkingPair();
      line(bank, "1812-08-02", -61, "PAGO TARJETA DE CREDITO");
      line(bank, "1812-08-03", -62, "Traspaso Internet a Linea Credito");
    })
  ).toEqual({ "card_payments other_side_not_covered": 1 });
});

it("counts apart a card payment that the statements of one card on file do not list", () => {
  expect(
    adds(() => {
      const { bank } = checkingPair();
      const [covered, open] = ["7746", "7747"].map((last4) => createTempCardMaster({ issuer: "santander", last4, key: `own-money-${last4}` }));
      const bill = db.prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency) VALUES (?, 'A', 'vitest-own-money.pdf', ?, ?, ?, 'clp')`
      );
      bill.run(covered, "31/10/2013", "01/05/2013", "31/10/2013");
      bill.run(open, "31/12/2013", "01/12/2013", "31/12/2013");
      line(bank, "2013-08-02", -61, "PAGO TARJETA DE CREDITO");
    })
  ).toEqual({ "card_payments maybe_a_card_not_held": 1 });
});
