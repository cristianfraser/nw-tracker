import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { applyBrokerDividendStatement, applyFintualDividendDetails, planFintualDividendDetails } from "./brokerDividendStatementApply.js";
import { getMovementDividendDetail } from "./movementDividendDetails.js";

/**
 * Pairing a printed dividend with its ledger row: the ledger dates a reinvested dividend on
 * the DRIP day (up to five days after the broker's payment date) at the NET amount, so the
 * match is instrument + net + ±5 days, and anything the ledger lacks or holds twice is a
 * conflict rather than a guess.
 */
describe("broker.dividend_statement pairing", () => {
  const created: number[] = [];

  afterEach(() => {
    for (const id of created.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    // The apply keeps an old dividend nothing holds: the tax payloads other files read name it.
    db.prepare(`DELETE FROM broker_dividend_gaps WHERE symbol = 'VTGAPX'`).run();
  });

  function twoAccounts(): { holder: number; cash: number } {
    const rows = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 2`).all() as { id: number }[];
    if (rows.length < 2) throw new Error("need two accounts in the test DB");
    return { holder: rows[0]!.id, cash: rows[1]!.id };
  }

  function thirdAccount(): number {
    const row = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 1 OFFSET 2`).get() as { id: number } | undefined;
    if (!row) throw new Error("need three accounts in the test DB");
    return row.id;
  }

  function seed(holder: number, cash: number, amount: number, day: string): number {
    const id = Number(
      db
        .prepare(
          `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note, flow_kind)
           VALUES (?, ?, ?, 'usd', ?, 'vitest-fintual-acciones', 'dividend_payout')`
        )
        .run(holder, cash, toMinorIn(amount, "usd"), day).lastInsertRowid
    );
    created.push(id);
    return id;
  }

  /** A day on which the printed dividend of 2026-07-31 is still recent, and one on which it is old. */
  const RECENT = "2026-08-20";
  const OLD = "2027-03-01";

  const printed = (over: Partial<Parameters<typeof planFintualDividendDetails>[0][number]> = {}) => ({
    date: "2026-07-31",
    symbol: "VTAAA",
    gross: 3.2,
    withholding: 0.48,
    net: 2.72,
    per_share: 1.25,
    position_qty: 2.56,
    record_date: "2026-06-18",
    withholding_rate_pct: 15,
    withholding_jurisdiction: "US",
    tax_country: "CHL",
    ...over,
  });

  it("matches the DRIP-dated ledger row within five days and writes the breakdown", () => {
    const { holder, cash } = twoAccounts();
    const id = seed(holder, cash, 2.72, "2026-08-05");
    const accounts = { holderFor: () => [holder], fintualUsd: cash };

    const [plan] = planFintualDividendDetails([printed()], "fintual_cartola", "cartola_julio.pdf", accounts);
    expect(plan).toMatchObject({ movement_id: id, conflict: null, already_recorded: false });

    const outcomes = applyFintualDividendDetails([plan!]);
    expect(outcomes).toEqual([{ movement_id: id, outcome: "inserted" }]);
    expect(getMovementDividendDetail(id)).toMatchObject({
      gross_amount: 3.2,
      withholding_amount: 0.48,
      withholding_rate_pct: 15,
      withholding_jurisdiction: "US",
      tax_residency_country: "CHL",
      per_share_amount: 1.25,
      record_date: "2026-06-18",
      pay_date: "2026-07-31",
      source: "fintual_cartola",
      source_ref: "cartola_julio.pdf",
    });

    // Second run over the same document: recognised, nothing rewritten.
    const [again] = planFintualDividendDetails([printed()], "fintual_cartola", "cartola_julio.pdf", accounts);
    expect(again!.already_recorded).toBe(true);
    expect(applyFintualDividendDetails([again!])).toEqual([{ movement_id: id, outcome: "unchanged" }]);
  });

  it("prefers the same-day row, and waits for a missing ledger row, and reports an ambiguous one as a conflict", () => {
    const { holder, cash } = twoAccounts();
    const accounts = { holderFor: () => [holder], fintualUsd: cash };

    const [missing] = planFintualDividendDetails([printed()], "fintual_certificado", "certificado.pdf", accounts, RECENT);
    expect(missing!.waiting).toMatch(/no dividend_payout of VTAAA/);

    seed(holder, cash, 2.72, "2026-08-04");
    const exact = seed(holder, cash, 2.72, "2026-07-31");
    const [sameDay] = planFintualDividendDetails([printed()], "fintual_certificado", "certificado.pdf", accounts);
    expect(sameDay).toMatchObject({ movement_id: exact, conflict: null });

    seed(holder, cash, 2.72, "2026-07-31");
    const [ambiguous] = planFintualDividendDetails([printed()], "fintual_certificado", "certificado.pdf", accounts);
    expect(ambiguous!.conflict).toMatch(/several ledger dividends/);
  });

  it("flags a ledger row whose net disagrees with the document instead of matching by date", () => {
    const { holder, cash } = twoAccounts();
    const accounts = { holderFor: () => [holder], fintualUsd: cash };
    // Booked gross (3,20) where the document says the account received 2,72.
    seed(holder, cash, 3.2, "2026-07-31");
    const [plan] = planFintualDividendDetails([printed()], "fintual_cartola", "cartola_julio.pdf", accounts);
    expect(plan!.conflict).toMatch(/read 3\.2 .* but the document prints net 2\.72/);
  });

  it("waits for a ticker held nowhere yet, and refuses one in several accounts", () => {
    const { holder, cash } = twoAccounts();
    const [none] = planFintualDividendDetails([printed()], "fintual_cartola", "x.pdf", { holderFor: () => [], fintualUsd: cash }, RECENT);
    expect(none!.waiting).toMatch(/no account holds VTAAA/);
    const [many] = planFintualDividendDetails([printed()], "fintual_cartola", "x.pdf", {
      holderFor: () => [holder, cash],
      fintualUsd: cash,
    });
    expect(many!.conflict).toMatch(/several accounts hold VTAAA/);
  });

  it("with no ledger row at all, is a conflict while recent and a history gap once old", () => {
    const { holder, cash } = twoAccounts();
    const accounts = { holderFor: () => [holder], fintualUsd: cash };
    const plan = (today: string, over = accounts) => planFintualDividendDetails([printed()], "fintual_cartola", "x.pdf", over, today)[0]!;

    // The boundary: 60 days after the printed day it is still recent, the next day it is not.
    expect(plan("2026-09-29")).toMatchObject({ history_gap: false, conflict: null, waiting: expect.stringMatching(/no dividend_payout/) });
    expect(plan("2026-09-30")).toMatchObject({ history_gap: true, conflict: null, waiting: null, movement_id: null });
    expect(plan(OLD, { holderFor: () => [], fintualUsd: cash })).toMatchObject({ history_gap: true, conflict: null });
    expect(applyFintualDividendDetails([plan(OLD)])).toEqual([]);

    // A row that disagrees is no missing document, however old.
    seed(holder, cash, 3.2, "2026-07-31");
    expect(plan(OLD)).toMatchObject({ history_gap: false, conflict: expect.stringMatching(/prints net/) });
  });

  it("is a conflict at any age when the ledger holds the same net under another account", () => {
    const { holder, cash } = twoAccounts();
    const other = thirdAccount();
    const plan = (dividends: Parameters<typeof planFintualDividendDetails>[0], accounts: Parameters<typeof planFintualDividendDetails>[3]) =>
      planFintualDividendDetails(dividends, "fintual_cartola", "x.pdf", accounts, OLD);
    const held = { holderFor: () => [holder], fintualUsd: cash };
    const stray = { history_gap: false, movement_id: null, conflict: expect.stringMatching(/under another account/) };

    // Booked from the account of another spelling of the ticker: whether the printed one is held or not.
    const id = seed(other, cash, 2.72, "2026-08-04");
    expect(plan([printed()], held)[0]).toMatchObject(stray);
    expect(plan([printed()], { holderFor: () => [], fintualUsd: cash })[0]).toMatchObject(stray);
    // That account's own dividend, printed beside this one, is not it; nor is another net.
    const twin = printed({ symbol: "VTBBB", date: "2026-08-03" });
    const own = { holderFor: (t: string) => (t === "VTBBB" ? [other] : [holder]), fintualUsd: cash };
    expect(plan([printed(), twin], own)).toMatchObject([{ history_gap: true, conflict: null }, { movement_id: id, conflict: null }]);
    // Printed a year apart, it explains nothing.
    expect(plan([printed(), { ...twin, date: "2025-08-03" }], own)[0]).toMatchObject(stray);
    expect(plan([printed({ gross: 3.4, net: 2.92 })], held)[0]).toMatchObject({ history_gap: true, conflict: null });
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);

    // Paid by the right account into another one, with the wallet on file or not.
    seed(holder, other, 2.72, "2026-07-31");
    expect(plan([printed()], held)[0]).toMatchObject(stray);
    expect(plan([printed()], { ...held, fintualUsd: null })[0]).toMatchObject(stray);
  });

  it("ends with the same breakdown whether the payout arrives before or after the statement", () => {
    const { holder, cash } = twoAccounts();
    const accounts = { holderFor: () => [holder], fintualUsd: cash };
    const send = () => applyFintualDividendDetails(planFintualDividendDetails([printed()], "fintual_cartola", "x.pdf", accounts, OLD));
    const detail = (id: number) => {
      const { movement_id: _id, created_at: _c, updated_at: _u, ...rest } = getMovementDividendDetail(id) as unknown as Record<string, unknown>;
      return rest;
    };

    const first = seed(holder, cash, 2.72, "2026-07-31");
    send();
    const inOrder = detail(first);
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(first);

    expect(send()).toEqual([]);
    const late = seed(holder, cash, 2.72, "2026-07-31");
    send();
    expect(detail(late)).toEqual(inOrder);
  });

  it("reports an old dividend of a ticker nothing holds as a gap through the kind's apply", () => {
    const payload = {
      broker: "fintual" as const,
      document: { kind: "monthly_statement" as const, name: "vitest-gap.pdf", label: "2026-07" },
      dividends: [printed({ symbol: "VTGAPX" })],
      interest: [],
    };
    expect(applyBrokerDividendStatement(payload, OLD).dividends[0]).toMatchObject({ history_gap: true, conflict: null, movement_id: null, outcome: null });
  });
});
