import { termDepositCertificateKind, type TermDepositCertificatePayload, type TermDepositReceiptPayload } from "nw-tracker-contracts";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { accountBucketSlug, assertAccountsPlaced, removeAccountPlacement } from "./accountPlacement.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { IngestConflict, IngestRefusal } from "./ingestReceiver.js";
import { minorAmountSql } from "./moneySql.js";
import { insertMovement } from "./movementWrites.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { termDepositPeriods } from "./termDepositPeriods.js";
import { applyTermDepositCertificate, applyTermDepositReceipt, settleTermDeposits, termDepositSchedule, termDepositValueOn } from "./termDeposits.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** Synthetic deposits: no real number or amount. 2024-03-04 is a Monday; 2024-04-06 a Saturday. */
const NUMBER = "099900000001";
const opened = (p: Partial<TermDepositReceiptPayload> = {}): TermDepositReceiptPayload => ({
  bank: "santander",
  deposit_number: NUMBER,
  event: "opened",
  currency: "clp",
  principal: 1_000_000,
  payout: 1_003_000,
  start_on: "2024-03-04",
  end_on: "2024-04-03",
  renewable: false,
  ...p,
});
const collected = (p: Partial<TermDepositReceiptPayload> = {}) =>
  opened({ event: "collected", principal: 1_006_000, payout: 1_009_000, start_on: "2024-05-03", end_on: "2024-06-03", renewable: true, ...p });

type Period = TermDepositCertificatePayload["periods"][number];
/** 2024-04-06 is a Saturday, so the period that ends then is certified to Monday the 8th. */
const period = (p: Partial<Period> = {}): Period => ({
  deposit_number: NUMBER,
  currency: "clp",
  start_on: "2024-03-04",
  end_on: "2024-04-08",
  principal: 1_000_000,
  payout: 1_003_000,
  real_interest: 1_000,
  origin: "03",
  ...p,
});
const renewal = (p: Partial<Period> = {}) => period({ start_on: "2024-04-08", end_on: "2024-05-13", principal: 1_003_000, payout: 1_006_000, ...p });
const certificate = (periods: Period[], p: Partial<TermDepositCertificatePayload> = {}): TermDepositCertificatePayload =>
  termDepositCertificateKind.payload.parse({
    bank: "santander",
    year: 2024,
    certificate_number: "7000001",
    periods,
    totals: { currency: "clp", real_positive: 1_000 * periods.length, real_negative: 0, adjusted_positive: 1_010 * periods.length, adjusted_negative: 0 },
    other_rows: 0,
    ...p,
  });

let seq = 0;
const apply = (p: TermDepositReceiptPayload, today: string) => applyTermDepositReceipt(p, `<vitest-dap-${++seq}@example.test>`, today);

/** The database's own deposit account (the synthetic person has one), set aside: these tests start from none. */
const made: number[] = [];
let preexisting: { id: number; asset_group_id: number }[] = [];
const extraMovements: number[] = [];

const depositAccounts = () =>
  (db.prepare(`SELECT id, asset_group_id FROM accounts`).all() as { id: number; asset_group_id: number }[]).filter((a) => accountKindSlugForAccountId(a.id) === "dap");

beforeAll(() => {
  preexisting = depositAccounts();
});

afterEach(() => {
  for (const id of extraMovements.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM term_deposit_receipts WHERE deposit_number LIKE '0999%'`).run();
  db.prepare(`DELETE FROM term_deposit_periods WHERE deposit_number LIKE '0999%'`).run();
  db.prepare(`DELETE FROM term_deposit_certificates WHERE certificate_number LIKE '70000%'`).run();
  for (const id of made.splice(0)) {
    removeAccountPlacement(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
  clearAggregationCache();
});

const rows = (accountId: number) =>
  db
    .prepare(`SELECT occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, flow_kind FROM movements WHERE account_id = ? ORDER BY occurred_on, id`)
    .all(accountId) as { occurred_on: string; amount: number; flow_kind: string | null }[];
const mark = (accountId: number, day: string) =>
  (db.prepare(`SELECT value FROM valuations WHERE account_id = ? AND as_of_date = ?`).get(accountId, day) as { value: number } | undefined)?.value;

function applied(p: TermDepositReceiptPayload, today: string): number {
  const s = apply(p, today);
  const id = s.account_id!;
  if (!made.includes(id)) made.push(id);
  return id;
}

describe("termDepositSchedule", () => {
  const o = { principal: 1_000_000, payout: 1_003_000, start_on: "2024-03-04", end_on: "2024-04-06", renewable: false };

  it("matures a deposit that does not renew on its last day, or the next bank day", () => {
    expect(termDepositSchedule(NUMBER, { opened: o }, "2024-04-07").closed).toBeNull();
    expect(termDepositSchedule(NUMBER, { opened: o }, "2024-04-08").closed).toEqual({ on: "2024-04-08", amount: 1_003_000 });
  });

  it("keeps a renewable one open at its last stated amount, and says it waits", () => {
    const s = termDepositSchedule(NUMBER, { opened: { ...o, renewable: true } }, "2024-06-01");
    expect(s).toMatchObject({ closed: null, awaiting_payout: true });
    expect(termDepositValueOn(s, "2024-06-01")).toBe(1_003_000);
  });

  it("takes the checking credit's day over the receipt's, and refuses another amount", () => {
    const c = { principal: 1_006_000, payout: 1_009_000, start_on: "2024-05-06", end_on: "2024-06-08", renewable: true };
    const facts = { opened: { ...o, renewable: true }, collected: c };
    expect(termDepositSchedule(NUMBER, { ...facts, credit: { occurred_on: "2024-06-10", amount: 1_009_000 } }, "2024-07-01").closed).toEqual({ on: "2024-06-10", amount: 1_009_000 });
    expect(() => termDepositSchedule(NUMBER, { ...facts, credit: { occurred_on: "2024-06-10", amount: 1_009_001 } }, "2024-07-01")).toThrow(IngestConflict);
  });

  it("runs straight between the amounts the receipts state", () => {
    const s = termDepositSchedule(NUMBER, { opened: { ...o, end_on: "2024-04-03" } }, "2024-03-19");
    expect(termDepositValueOn(s, "2024-03-03")).toBe(0);
    expect(termDepositValueOn(s, "2024-03-04")).toBe(1_000_000);
    expect(termDepositValueOn(s, "2024-03-19")).toBe(1_001_500);
  });
});

describe("termDepositSchedule with certified periods", () => {
  const { deposit_number: _n, currency: _c, ...p1 } = period();
  const { deposit_number: _n2, currency: _c2, ...p2 } = renewal();
  const receipt = { principal: 1_000_000, payout: 1_003_000, start_on: "2024-03-04", end_on: "2024-04-06", renewable: true };
  const of2024 = { certifiedYears: new Set([2024]) };

  it("takes a receipt's weekend for the bank day the certificate states", () => {
    const s = termDepositSchedule(NUMBER, { opened: receipt, periods: [p1, p2], ...of2024 }, "2024-12-31");
    expect(s).toMatchObject({ opened_on: "2024-03-04", principal: 1_000_000, closed: { on: "2024-05-13", amount: 1_006_000 }, awaiting_payout: false });
    expect(termDepositValueOn(s, "2024-04-08")).toBe(1_003_000);
  });

  it("does not take a period for the last one while its renewal's year has no certificate", () => {
    const late = { ...p1, start_on: "2024-11-04", end_on: "2024-12-04" };
    const facts = { periods: [late], ...of2024 };
    expect(termDepositSchedule(NUMBER, facts, "2025-06-01")).toMatchObject({ closed: null, awaiting_payout: true });
    expect(termDepositSchedule(NUMBER, { ...facts, certifiedYears: new Set([2024, 2025]) }, "2025-06-01").closed).toEqual({ on: "2024-12-04", amount: 1_003_000 });
    // Nothing certified yet says what the renewal paid: the credit does.
    expect(termDepositSchedule(NUMBER, { ...facts, credit: { occurred_on: "2025-01-02", amount: 1_009_000 } }, "2025-06-01").closed).toEqual({ on: "2025-01-02", amount: 1_009_000 });
  });

  it.each<[string, Parameters<typeof termDepositSchedule>[1]]>([
    ["another amount than the receipt", { opened: { ...receipt, payout: 1_003_001 }, periods: [p1] }],
    ["another day than the receipt", { opened: { ...receipt, end_on: "2024-04-03" }, periods: [p1] }],
    ["a renewal the receipt rules out", { opened: { ...receipt, renewable: false }, periods: [p1, p2] }],
    ["periods that overlap", { periods: [p1, { ...p2, start_on: "2024-04-05" }] }],
    ["a period after the payout receipt", { collected: receipt, periods: [p1, p2] }],
    ["a period the certificate should list and does not", { opened: receipt, periods: [p2] }],
    ["another amount than the bank paid", { periods: [p1], credit: { occurred_on: "2024-04-08", amount: 1_002_999 } }],
    ["a period that ends after the bank paid", { periods: [p1, p2], credit: { occurred_on: "2024-04-08", amount: 1_003_000 } }],
  ])("refuses %s", (_what, facts) => {
    expect(() => termDepositSchedule(NUMBER, { ...of2024, ...facts }, "2024-12-31")).toThrow(IngestConflict);
  });
});

describe("term deposit documents", () => {
  // The synthetic person's own deposit account would be the one used: moved off its kind for the test.
  const park = () => {
    const other = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_vista'`).get() as { id: number };
    for (const a of preexisting) db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE id = ?`).run(other.id, a.id);
  };
  const unpark = () => {
    for (const a of preexisting) db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE id = ?`).run(a.asset_group_id, a.id);
  };
  const withoutAccount = (body: () => void) => () => {
    park();
    try {
      body();
    } finally {
      for (const id of extraMovements.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
      for (const id of made.splice(0)) {
        removeAccountPlacement(id);
        db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
      }
      unpark();
      clearAggregationCache();
    }
  };

  it("creates the account in the tree and books an open deposit, then its maturity with no further mail", withoutAccount(() => {
    expect(depositAccounts()).toEqual([]);
    const id = applied(opened(), "2024-03-19");
    expect(accountBucketSlug(id)).toBe("cash_savings");
    assertAccountsPlaced();
    expect(rows(id)).toEqual([{ occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null }]);
    expect(accountMarkClpAtYmd(id, "2024-03-19")?.value_clp).toBe(1_001_500);

    expect(settleTermDeposits("2024-04-03").rows_changed).toBe(2);
    expect(rows(id)).toEqual([
      { occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null },
      { occurred_on: "2024-04-03", amount: 3_000, flow_kind: "savings_earnings" },
      { occurred_on: "2024-04-03", amount: -1_003_000, flow_kind: null },
    ]);
    expect(mark(id, "2024-04-03")).toBe(0);
    expect(accountMarkClpAtYmd(id, "2024-05-15")?.value_clp).toBe(0);
  }));

  it("writes nothing when nothing changed", withoutAccount(() => {
    const id = applied(opened(), "2024-05-01");
    const changes = () => (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
    const before = changes();
    expect(settleTermDeposits("2024-05-01").rows_changed).toBe(0);
    expect(changes()).toBe(before);
    expect(rows(id)).toHaveLength(3);
  }));

  it("derives the same ledger whichever receipt arrives first", withoutAccount(() => {
    const id = applied(collected(), "2024-07-01");
    expect(rows(id)[0]).toMatchObject({ occurred_on: "2024-05-03", amount: 1_006_000 });
    applied(opened({ renewable: true }), "2024-07-01");
    expect(rows(id)).toEqual([
      { occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null },
      { occurred_on: "2024-06-03", amount: 9_000, flow_kind: "savings_earnings" },
      { occurred_on: "2024-06-03", amount: -1_009_000, flow_kind: null },
    ].sort((a, b) => a.occurred_on.localeCompare(b.occurred_on)));
    expect(mark(id, "2024-05-03")).toBe(1_006_000);
  }));

  it("adds up the deposits open on one day", withoutAccount(() => {
    const id = applied(opened(), "2024-03-19");
    applied(opened({ deposit_number: "099900000002", principal: 500_000, payout: 501_000, start_on: "2024-03-11", end_on: "2024-04-10" }), "2024-03-19");
    expect(mark(id, "2024-03-11")).toBe(1_000_700 + 500_000);
  }));

  it("moves the payout to the day the checking account was credited", withoutAccount(() => {
    const id = applied(opened({ renewable: true }), "2024-04-20");
    expect(rows(id)).toHaveLength(1);
    extraMovements.push(
      insertMovement({ accountId: checkingAccountId(), amount: 1_003_100, currency: "clp", occurredOn: "2024-04-05", note: `import:cartola|2024-04|DAP ${NUMBER} ABONADO|doc:0000001`, evidence: { kind: "cartola", documentKey: null } })
    );
    const s = settleTermDeposits("2024-04-20");
    expect(s.awaiting_payout).toEqual([]);
    expect(rows(id).at(-1)).toMatchObject({ occurred_on: "2024-04-05", amount: -1_003_100 });
  }));

  it("does not book a deposit from days the account already has other rows for, and leaves those rows", withoutAccount(() => {
    const id = applied(opened(), "2024-05-01");
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
    extraMovements.push(insertMovement({ accountId: id, amount: 1_000_000, currency: "clp", occurredOn: "2024-03-04", note: "by hand", evidence: APP_EVIDENCE }));
    extraMovements.push(insertMovement({ accountId: id, amount: -1_000_000, currency: "clp", occurredOn: "2024-04-03", note: "by hand", evidence: APP_EVIDENCE }));
    expect(settleTermDeposits("2024-05-01")).toMatchObject({ rows_changed: 0, covered: [NUMBER] });
    expect(rows(id)).toHaveLength(2);
    // A later deposit is booked beside them.
    applied(opened({ deposit_number: "099900000003", start_on: "2024-04-10", end_on: "2024-05-10" }), "2024-05-01");
    expect(rows(id)).toHaveLength(3);
    expect(mark(id, "2024-04-10")).toBe(1_000_000);
  }));

  it("derives one ledger from a receipt and a certificate, whichever arrives first", withoutAccount(() => {
    const mail = opened({ end_on: "2024-04-06", renewable: true });
    const cert = certificate([period(), renewal()]);
    const id = applied(mail, "2024-12-31");
    expect(rows(id)).toHaveLength(1);
    expect(applyTermDepositCertificate(cert, "2024-12-31")).toMatchObject({ confirmed: [NUMBER], only_in_certificate: [], only_in_receipts: [], awaiting_payout: [] });
    const both = rows(id);
    // The renewal on 2024-04-08 has rows of its own.
    expect(both.map((r) => [r.occurred_on, r.amount]).sort()).toEqual([["2024-03-04", 1_000_000], ["2024-04-08", -1_003_000], ["2024-04-08", 1_003_000], ["2024-04-08", 3_000], ["2024-05-13", -1_006_000], ["2024-05-13", 3_000]]);
    expect(both.at(-1)).toMatchObject({ occurred_on: "2024-05-13", amount: -1_006_000 });

    db.prepare(`DELETE FROM term_deposit_receipts WHERE deposit_number = ?`).run(NUMBER);
    expect(settleTermDeposits("2024-12-31").rows_changed).toBe(0);
    applied(mail, "2024-12-31");
    expect(rows(id)).toEqual(both);
  }));

  it("creates a deposit only the certificate knows, and names one only a receipt does", withoutAccount(() => {
    const id = applied(opened({ deposit_number: "099900000005" }), "2024-12-31");
    const s = applyTermDepositCertificate(certificate([period()]), "2024-12-31");
    expect(s).toMatchObject({ confirmed: [], only_in_certificate: [NUMBER], only_in_receipts: ["099900000005"] });
    expect(rows(id)).toHaveLength(6);
    expect(applyTermDepositCertificate(certificate([period()]), "2024-12-31").rows_changed).toBe(0);
  }));

  /** The account's own rows from the deposit's second period on, as someone typed them. */
  const typedFrom = (id: number) => {
    db.prepare(`DELETE FROM term_deposit_receipts WHERE deposit_number LIKE '0999%'`).run();
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
    const typed = (occurredOn: string, amount: number, flowKind: string | null = null) => extraMovements.push(insertMovement({ accountId: id, amount, currency: "clp", occurredOn, note: "by hand", flowKind, evidence: APP_EVIDENCE }));
    typed("2024-04-08", 1_003_000);
    typed("2024-05-13", 3_000, "savings_earnings");
    typed("2024-05-13", -1_006_000);
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2024-04-08', 1003000, 'clp'), (?, '2024-05-13', 0, 'clp')`).run(id, id);
  };
  /** The capital-markets desk's charge that opened the deposit, on a checking account. */
  const charge = (occurredOn: string) => {
    const documentNo = NUMBER.slice(-7);
    extraMovements.push(insertMovement({ accountId: checkingAccountId(), amount: -1_000_000, currency: "clp", occurredOn, note: `import:cartola|2024-03|Principal|Cargo Mercado Capitales|on:${occurredOn}|amt:-1000000|doc:${documentNo}|idx:7`, evidence: { kind: "cartola", documentKey: null } }));
    stateListingFactsOfFixtures();
  };
  const balance = (id: number, day: string) =>
    (db.prepare(`SELECT COALESCE(SUM(${minorAmountSql("amount_minor", "currency")}), 0) AS n FROM movements WHERE account_id = ? AND occurred_on <= ?`).get(id, day) as { n: number }).n;

  it("adds the periods before the account's own first row, paid by the checking debit, and leaves every later balance", withoutAccount(() => {
    const id = applied(opened(), "2024-12-31");
    typedFrom(id);
    charge("2024-03-05");
    const s = applyTermDepositCertificate(certificate([period(), renewal()]), "2024-12-31");
    expect(s).toMatchObject({ rows_changed: 3, covered: [], added_before: [{ deposit_number: NUMBER, from: "2024-03-04", to: "2024-04-08", paid_on: "2024-03-05" }] });
    expect(["2024-03-04", "2024-04-08", "2024-05-13"].map((d) => balance(id, d))).toEqual([1_000_000, 1_003_000, 0]);
    expect(rows(id)[0]).toEqual({ occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null });
    expect([mark(id, "2024-03-04"), mark(id, "2024-04-05"), mark(id, "2024-04-08"), mark(id, "2024-04-09"), mark(id, "2024-05-13")]).toEqual([1_000_000, 1_002_743, 1_003_000, undefined, 0]);
    expect(settleTermDeposits("2024-12-31").rows_changed).toBe(0);
    expect(termDepositPeriods("2024-12-31")).toMatchObject({ paid: [{ start_on: "2024-03-04", bank: "santander" }, { start_on: "2024-04-08", bank: "santander" }], unknown: [] });
  }));

  it("books the first principal as an opening balance until its checking debit is on file", withoutAccount(() => {
    const id = applied(opened(), "2024-12-31");
    typedFrom(id);
    expect(applyTermDepositCertificate(certificate([period(), renewal()]), "2024-12-31").added_before).toMatchObject([{ paid_on: null }]);
    expect(rows(id)[0]).toMatchObject({ amount: 1_000_000, flow_kind: "opening_balance" });
    charge("2024-03-04");
    expect(settleTermDeposits("2024-12-31").rows_changed).toBe(1);
    expect(rows(id)[0]).toMatchObject({ flow_kind: null });
  }));

  it("adds nothing when the account's rows already renew into that day", withoutAccount(() => {
    const id = applied(opened(), "2024-12-31");
    typedFrom(id);
    extraMovements.push(insertMovement({ accountId: id, amount: -1_003_000, currency: "clp", occurredOn: "2024-04-08", note: "by hand", evidence: APP_EVIDENCE }));
    expect(applyTermDepositCertificate(certificate([period(), renewal()]), "2024-12-31")).toMatchObject({ rows_changed: 0, covered: [NUMBER], added_before: [] });
  }));

  it("fills what a certificate stored before its real interest was read lacks, and refuses another figure", withoutAccount(() => {
    const cert = certificate([period(), renewal()]);
    made.push(applyTermDepositCertificate(cert, "2024-12-31").account_id!);
    db.prepare(`UPDATE term_deposit_periods SET real_interest_minor = NULL, origin = NULL WHERE deposit_number = ?`).run(NUMBER);
    db.prepare(`UPDATE term_deposit_certificates SET currency = NULL, other_rows = NULL WHERE certificate_number = '7000001'`).run();
    applyTermDepositCertificate(cert, "2024-12-31");
    expect(db.prepare(`SELECT DISTINCT real_interest_minor AS r, origin FROM term_deposit_periods WHERE deposit_number = ?`).all(NUMBER)).toEqual([{ r: 1_000, origin: "03" }]);
    expect(db.prepare(`SELECT currency, other_rows FROM term_deposit_certificates WHERE certificate_number = '7000001'`).get()).toEqual({ currency: "clp", other_rows: 0 });
    const other = certificate([period({ real_interest: 999 }), renewal({ real_interest: 1_001 })]);
    expect(() => applyTermDepositCertificate(other, "2024-12-31")).toThrow(IngestConflict);
  }));

  it("refuses a rectified certificate that changes or drops a period", withoutAccount(() => {
    made.push(applyTermDepositCertificate(certificate([period(), renewal()]), "2024-12-31").account_id!);
    const rectified = { certificate_number: "7000002" };
    expect(() => applyTermDepositCertificate(certificate([period({ payout: 1_002_000 }), renewal()], rectified), "2024-12-31")).toThrow(IngestConflict);
    expect(() => applyTermDepositCertificate(certificate([period()], rectified), "2024-12-31")).toThrow(IngestConflict);
  }));

  it("refuses a second receipt that states something else, and a deposit in another currency", withoutAccount(() => {
    applied(opened(), "2024-03-19");
    expect(() => apply(opened({ payout: 1_004_000 }), "2024-03-19")).toThrow(IngestConflict);
    expect(() => apply(opened({ deposit_number: "099900000004", currency: "usd" }), "2024-03-19")).toThrow(IngestRefusal);
  }));
});
