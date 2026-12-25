import { minorAmountSql } from "./moneySql.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { brokerNotificationsKind } from "nw-tracker-contracts";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";
import {
  applyFintualEmailMovements,
  markFintualDuplicates,
  pairedDividendTicker,
  planFintualEmailBatch,
  tickerFromFundName,
} from "./fintualEmailImport.js";
import type { FintualPlannedMovement } from "./fintualPlannedMovement.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { brokerPlanRow } from "./brokerAdapter.js";

/** The real 2026-08-05 SPY pair — the movements this whole connector was built to capture. */
const DIVIDEND = brokerNotification({
  kind: "dividend",
  subject: "Recibiste un dividendo de SPY por 1,67 dólares",
  occurred_at: "2026-08-05T06:07:41Z",
  ticker: "SPY",
  amount: 1.67,
  currency: "usd",
});
const REINVEST = brokerNotification({
  kind: "buy",
  subject: "Invertiste US $1,67 dólares en 0,009938466 acciones de State Street SPDR S&P 500 ETF Trust",
  occurred_at: "2026-08-05T13:33:15Z",
  fund_name: "State Street SPDR S&P 500 ETF Trust",
  amount: 1.67,
  units: "0.009938466",
  currency: "usd",
});

describe("fintualEmailImport", () => {
  const created: number[] = [];
  const createdAccounts: number[] = [];
  const declaredNumbers: string[] = [];

  /** Declares `number` as the peso account number of `accountId` (what a retiro mail's «Destino Cuenta» names). */
  function declarePesoNumber(accountId: number, number: string): string {
    const known = db
      .prepare(`SELECT number FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`)
      .get(accountId) as { number: string } | undefined;
    if (known) return known.number;
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(
      accountId,
      number
    );
    declaredNumbers.push(number);
    return number;
  }

  let checkingNumber = "";
  beforeAll(() => {
    try {
      checkingNumber = declarePesoNumber(checkingAccountId(), "9990001001");
    } catch {
      checkingNumber = ""; // a database without a cuenta corriente: its retiro tests return early
    }
  });
  afterAll(() => {
    for (const number of declaredNumbers.splice(0)) db.prepare(`DELETE FROM bank_account_numbers WHERE number = ?`).run(number);
  });

  /** A retiro mail that prints the corriente's number, like every bank-paid retiro before the vista. */
  const retiroPaid = (o: Parameters<typeof fintualRetiroPaid>[0]) =>
    fintualRetiroPaid({ destination_account: checkingNumber || undefined, ...o });

  afterEach(() => {
    for (const id of created.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    for (const id of createdAccounts.splice(0)) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  });

  /** The SPY position (the test person holds one) and the Fintual USD cash, created when missing. */
  function seedFintualAccounts(): { spy: number; cash: number } | null {
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return null;
    const mk = (name: string, ticker: string | null, importKey: string | null): number => {
      db.prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, equity_ticker, import_key)
         VALUES (?, ?, 0, datetime('now'), ?, ?)`
      ).run(group.id, name, ticker, importKey);
      const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
      createdAccounts.push(id);
      return id;
    };
    const existingSpy = db.prepare(`SELECT id FROM accounts WHERE equity_ticker = 'SPY'`).get() as { id: number } | undefined;
    return {
      spy: existingSpy?.id ?? mk("vitest SPY", "SPY", null),
      cash: mk("vitest Fintual USD", null, "import:panel|kind=usd|key=fintual_usd"),
    };
  }

  it("resolves a reinvestment's holding by pairing it with its dividend", () => {
    // The purchase subject names the fund, never the ticker; the dividend names the ticker.
    // Same amount, same day = the DRIP pair, which identifies the holding with no lookup table.
    const events = [DIVIDEND, REINVEST];
    expect(events[1]!.ticker).toBeNull();
    expect(pairedDividendTicker(events[1]!, events)).toBe("SPY");
  });

  it("falls back to the fund-name map for an ordinary purchase", () => {
    // No dividend to pair with — e.g. "Invertiste US $2.867,19 … acciones de Linde plc".
    expect(tickerFromFundName("Linde plc")).toBe("LIN");
    expect(tickerFromFundName("State Street SPDR S&P 500 ETF Trust")).toBe("SPY");
    expect(tickerFromFundName("Some Brand New Fund")).toBeNull();
  });

  it("refuses a buy of an unknown fund and names it for the feeder's lookup", () => {
    const seeded = seedFintualAccounts();
    if (!seeded) return;
    const unknown = brokerNotification({
      kind: "buy",
      subject: "Invertiste US $50,00 dólares en 0,5 acciones de Some Brand New Fund",
      occurred_at: "2026-08-06T14:00:00Z",
      fund_name: "Some Brand New Fund",
      amount: 50,
      units: "0.5",
      price: 100,
      currency: "usd",
    });
    const [buy] = planFintualEmailBatch([unknown]);
    expect(buy!.requires_manual).toMatch(/neither Fintual.s positions read nor its catalog names "Some Brand New Fund"/);
    expect(buy!.unknown_fund).toEqual({ name: "Some Brand New Fund", price: 100 });
    const row = brokerPlanRow(buy!);
    expect(row.state).toBe("manual");
    expect(row.unknown_fund).toEqual({ name: "Some Brand New Fund", price: 100 });
  });

  it("plans the SPY pair as the ledger's own DRIP shape", () => {
    const seeded = seedFintualAccounts();
    if (!seeded) return;
    const planned = planFintualEmailBatch([
      DIVIDEND,
      REINVEST,
    ]);
    expect(planned).toHaveLength(2);
    expect(planned.every((p) => p.requires_manual == null)).toBe(true);

    const dividend = planned.find((p) => p.source.kind === "dividend")!;
    const buy = planned.find((p) => p.source.kind === "buy")!;
    // Dividend flows equity → cash; the reinvestment flows back carrying the units.
    expect(dividend.from_account_id).toBe(buy.to_account_id);
    expect(dividend.to_account_id).toBe(buy.from_account_id);
    expect(dividend.flow_kind).toBe("dividend_payout");
    expect(dividend.units_delta).toBeNull();
    expect(buy.flow_kind).toBe("stock_buy");
    expect(buy.units_delta).toBe("0.009938466");
    expect(buy.occurred_on).toBe("2026-08-05");
  });

  it("prefers the fund name over the amount pairing when reinvestment is off", () => {
    // Dividend reinvestment disabled, and the cash later spent on a DIFFERENT instrument that
    // happens to cost the same on the same day. Pairing would say SPY; the subject says LIN.
    const seeded = seedFintualAccounts();
    if (!seeded) return;
    const dividend = DIVIDEND;
    const otherBuy = brokerNotification({
      kind: "buy",
      subject: "Invertiste US $1,67 dólares en 0,002 acciones de Linde plc",
      occurred_at: "2026-08-05T14:00:00Z",
      fund_name: "Linde plc",
      amount: 1.67,
      units: "0.002",
      currency: "usd",
    });
    // Both resolve and they disagree → refuse rather than pick one.
    const planned = planFintualEmailBatch([dividend, otherBuy]);
    const buy = planned.find((p) => p.source.kind === "buy")!;
    expect(buy.requires_manual).toMatch(/names LIN but pairs by amount with a SPY dividend/);
    // The dividend itself is unaffected — it is always equity → cash.
    expect(planned.find((p) => p.source.kind === "dividend")!.requires_manual).toBeNull();
  });

  it("still books the dividend correctly when nothing is reinvested", () => {
    const seeded = seedFintualAccounts();
    if (!seeded) return;
    // No "Invertiste" mail at all — the dividend stands alone as cash into the wallet.
    const planned = planFintualEmailBatch([DIVIDEND]);
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({
      flow_kind: "dividend_payout",
      from_account_id: seeded.spy,
      to_account_id: seeded.cash,
      requires_manual: null,
    });
  });

  /**
   * Synthesis and promotion both need the retiro fully resolved first: an unrecognised goal (or
   * a body without a single cuota count, as here) refuses rather than guessing which account
   * paid or how many cuotas it sold.
   */
  it("refuses a retiro it cannot fully resolve instead of synthesizing", () => {
    const planned = planFintualEmailBatch([
      retiroPaid({ goal: "Reserva", amount_clp: 2000000, units: null, at: "2026-07-08T15:13:19Z" }),
    ]);
    expect(planned[0]!.requires_manual).not.toBeNull();
    expect(planned[0]!.from_account_id).toBeNull();
    expect(planned[0]!.promote_movement_id).toBeUndefined();
    expect(planned[0]!.synthesized).toBeUndefined();
  });

  /**
   * The retiro's cuota count rides the promotion: the goal's value is cuotas × px, so a
   * promoted transfer without `units_delta` would leave the goal's value unchanged forever.
   * Snippet text is the real 2026-08-07 mail.
   */
  it("promotes the checking credit with the cuota count from the e-mail body", () => {
    let checkingId: number;
    try {
      checkingId = checkingAccountId();
    } catch {
      return; // synthetic DB without a cuenta corriente — nothing to pair against
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, 'vitest Reserva', 0, datetime('now'), 'import:fintual|cert|key=vitest-reserva')`
    ).run(group.id);
    createdAccounts.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);
    const goalId = createdAccounts[createdAccounts.length - 1]!;

    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, 1300000, 'clp', '2026-08-10', 'vitest-retiro-credit')`
    ).run(checkingId);
    const creditId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    created.push(creditId);

    const email = retiroPaid({
      goal: "vitest Reserva",
      amount_clp: 1300000,
      units: "962.3128",
      at: "2026-08-07T19:56:08Z",
    });

    const planned = planFintualEmailBatch([email]);
    expect(planned[0]).toMatchObject({
      promote_movement_id: creditId,
      from_account_id: goalId,
      units_delta: "962.3128",
      // The e-mail's payment date (Friday), not the bank's next-workday posting date (Monday
      // the 10th): the wire beat the 14:00 cutoff, and Friday is still inside the cartola
      // re-import dedupe window for a Monday bank row.
      occurred_on: "2026-08-07",
      requires_manual: null,
    });

    applyFintualEmailMovements(planned);
    const row = db
      .prepare(
        `SELECT from_account_id, to_account_id, units_delta, occurred_on FROM movements WHERE id = ?`
      )
      .get(creditId) as {
      from_account_id: number;
      to_account_id: number;
      units_delta: number;
      occurred_on: string;
    };
    expect(row.from_account_id).toBe(goalId);
    expect(row.to_account_id).toBe(checkingId);
    expect(row.units_delta).toBeCloseTo(962.3128, 4);
    expect(row.occurred_on).toBe("2026-08-07");
  });

  it("dates a month-straddling retiro on the payment day and keeps the bank date as its posting", () => {
    // Paid the 31st, posted the 1st: the display reads August, the cartola checks read the
    // September posting (`movement_bank_postings`).
    let checkingId: number;
    try {
      checkingId = checkingAccountId();
    } catch {
      return;
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, 'vitest Reserva3', 0, datetime('now'), 'import:fintual|cert|key=vitest-reserva3')`
    ).run(group.id);
    createdAccounts.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, 500000, 'clp', '2026-09-01', 'vitest-retiro-credit-3')`
    ).run(checkingId);
    created.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);

    const planned = planFintualEmailBatch([
      retiroPaid({ goal: "vitest Reserva3", amount_clp: 500000, units: "350.25", at: "2026-08-31T19:00:00Z" }),
    ]);
    expect(planned[0]!.requires_manual).toBeNull();
    expect(planned[0]!.occurred_on).toBe("2026-08-31");
    const creditId = planned[0]!.promote_movement_id!;
    expect(creditId).toBe(created[created.length - 1]);
    applyFintualEmailMovements(planned);
    expect(
      (db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(creditId) as { occurred_on: string })
        .occurred_on
    ).toBe("2026-08-31");
    expect(bankPostedOn(creditId, checkingId)).toBe("2026-09-01");
  });

  it("refuses to promote a retiro whose body names no single cuota count", () => {
    let checkingId: number;
    try {
      checkingId = checkingAccountId();
    } catch {
      return;
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, 'vitest Reserva Dos', 0, datetime('now'), 'import:fintual|cert|key=vitest-reserva2')`
    ).run(group.id);
    createdAccounts.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, 2000000, 'clp', '2026-08-10', 'vitest-retiro-credit-2')`
    ).run(checkingId);
    created.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);

    // A multi-fund goal prints one count per fund — ingest then sends no cuota count at all.
    const planned = planFintualEmailBatch([
      retiroPaid({ goal: "vitest Reserva Dos", amount_clp: 2000000, units: null, at: "2026-08-07T19:56:08Z" }),
    ]);
    expect(planned[0]!.requires_manual).toMatch(/cuota/);
    expect(planned[0]!.promote_movement_id).toBeUndefined();
  });

  it("matches a certificado-dated row five days earlier as the same event", () => {
    // E-mails carry the PAYMENT date; the certificado dates the dividend at its accrual date,
    // up to five days before. Without the window the same event imports twice.
    const accounts = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 2`).all() as {
      id: number;
    }[];
    if (accounts.length < 2) return;
    const [from, to] = [accounts[0]!.id, accounts[1]!.id];
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, ?, 167, 'usd', '2026-07-31', 'vitest-cert-dated')`
    ).run(from, to);
    created.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);

    const planned: FintualPlannedMovement = {
      source: DIVIDEND,
      occurred_on: "2026-08-05", // payment date, 5 days after the accrual date above
      from_account_id: from,
      to_account_id: to,
      account_id: null,
      amount: 1.67,
      currency: "usd",
      counter_amount: null,
      counter_currency: null,
      create_account: null,
      units_delta: null,
      flow_kind: "dividend_payout",
      note: "vitest",
      duplicate_of: null,
      requires_manual: null,
    };
    expect(markFintualDuplicates([planned])[0]!.duplicate_of).toBe(created[created.length - 1]);

    // Outside the window it is a different event.
    expect(
      markFintualDuplicates([{ ...planned, occurred_on: "2026-08-12" }])[0]!.duplicate_of
    ).toBeNull();
  });

  it("keeps two same-peso dollar purchases a few days apart as two events", () => {
    // A second «Compraste dólares» of the same pesos four days after the first was matched to
    // the first purchase's row and never booked.
    const accounts = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 2`).all() as {
      id: number;
    }[];
    if (accounts.length < 2) return;
    const [from, to] = [accounts[0]!.id, accounts[1]!.id];
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, counter_amount_minor,
         counter_currency, occurred_on, flow_kind, note)
       VALUES (?, ?, 300000, 'clp', 29140, 'usd', '2026-08-03', 'fx_exchange', 'vitest-fx-first')`
    ).run(from, to);
    const firstId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    created.push(firstId);

    const purchase = (occurred_on: string, dollars: number): FintualPlannedMovement => ({
      source: DIVIDEND,
      occurred_on,
      from_account_id: from,
      to_account_id: to,
      account_id: null,
      amount: 300000,
      currency: "clp",
      counter_amount: dollars,
      counter_currency: "usd",
      create_account: null,
      units_delta: null,
      flow_kind: "fx_exchange",
      note: "vitest",
      duplicate_of: null,
      requires_manual: null,
    });

    const [first, second] = markFintualDuplicates([
      purchase("2026-08-03", 291.4),
      purchase("2026-08-07", 292.1),
    ]);
    expect(first!.duplicate_of).toBe(firstId);
    expect(second!.duplicate_of).toBeNull();

    // Same pesos and dollars: still one row for one mail, the nearer mail keeps it.
    const [early, onDay] = markFintualDuplicates([
      purchase("2026-07-31", 291.4),
      purchase("2026-08-03", 291.4),
    ]);
    expect(onDay!.duplicate_of).toBe(firstId);
    expect(early!.duplicate_of).toBeNull();
  });

  it("books a retiro to the Fintual balance as goal → Fintual CLP, never touching checking", () => {
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    const mk = (name: string, importKey: string): number => {
      const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as
        | { id: number }
        | undefined;
      if (existing) return existing.id;
      db.prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
         VALUES (?, ?, 0, datetime('now'), ?)`
      ).run(group.id, name, importKey);
      const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
      createdAccounts.push(id);
      return id;
    };
    const goalId = mk("vitest Reserva Disp", "import:fintual|cert|key=vitest-reserva-disp");
    const balanceId = mk("vitest Fintual CLP", "import:panel|kind=clp|key=fintual_clp");

    const email = retiroPaid({
      goal: "vitest Reserva Disp",
      amount_clp: 100000,
      units: "62.8396",
      at: "2097-09-29T14:00:33Z",
      paid_to: "broker_balance",
    });
    const planned = planFintualEmailBatch([email]);
    expect(planned[0]).toMatchObject({
      from_account_id: goalId,
      to_account_id: balanceId,
      units_delta: "62.8396",
      occurred_on: "2097-09-29",
      requires_manual: null,
      duplicate_of: null,
    });
    expect(planned[0]!.synthesized).toBeUndefined();
    expect(planned[0]!.promote_movement_id).toBeUndefined();

    expect(applyFintualEmailMovements(planned)).toBe(1);
    const mov = db
      .prepare(`SELECT id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta FROM movements WHERE from_account_id = ?`)
      .get(goalId) as { id: number; to_account_id: number; amount: number; units_delta: number };
    created.push(mov.id);
    expect(mov).toMatchObject({ to_account_id: balanceId, amount: 100000 });
    expect(mov.units_delta).toBeCloseTo(62.8396, 4);
    // A later run finds it.
    expect(planFintualEmailBatch([email])[0]!.duplicate_of).toBe(mov.id);
  });

  /**
   * A retiro paid in the morning has no checking credit to promote until the nightly xlsx
   * import — the mail alone (exact amount, payment date, goal, cuota count) is enough to write
   * the transfer, so the goal's cuotas drop the day they were sold instead of the NAV drop
   * stranding in the day's P/L. The checking importers later skip the bank's listing as
   * superseded_by_transfer and stamp the confirmation row this synthesis records.
   */
  // 2093 has 2026's weekdays and no bank document: on a day the bank's documents cover, nothing is synthesized.
  it("synthesizes the transfer from the mail when the checking credit is not imported yet", () => {
    let checkingId: number;
    try {
      checkingId = checkingAccountId();
    } catch {
      return; // synthetic DB without a cuenta corriente
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, 'vitest Reserva Synth', 0, datetime('now'), 'import:fintual|cert|key=vitest-reserva-synth')`
    ).run(group.id);
    const goalId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    createdAccounts.push(goalId);

    const email = retiroPaid({
      goal: "vitest Reserva Synth",
      amount_clp: 654321,
      units: "452.7789",
      at: "2093-08-07T15:17:53Z",
    });
    const planned = planFintualEmailBatch([email]);
    expect(planned[0]).toMatchObject({
      from_account_id: goalId,
      to_account_id: checkingId,
      units_delta: "452.7789",
      occurred_on: "2093-08-07",
      synthesized: true,
      requires_manual: null,
      duplicate_of: null,
    });
    expect(planned[0]!.promote_movement_id).toBeUndefined();

    expect(applyFintualEmailMovements(planned)).toBe(1);
    const mov = db
      .prepare(
        `SELECT id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta, occurred_on FROM movements WHERE from_account_id = ?`
      )
      .get(goalId) as {
      id: number;
      to_account_id: number;
      amount: number;
      units_delta: number;
      occurred_on: string;
    };
    created.push(mov.id);
    expect(mov.to_account_id).toBe(checkingId);
    expect(mov.amount).toBe(654321);
    expect(mov.units_delta).toBeCloseTo(452.7789, 4);
    expect(mov.occurred_on).toBe("2093-08-07");

    const expectation = db
      .prepare(
        `SELECT message_id, ${minorAmountSql("amount_clp_minor", "'clp'")} AS amount_clp, paid_on, confirmed_on FROM fintual_synthetic_retiro_transfers
         WHERE movement_id = ?`
      )
      .get(mov.id) as { message_id: string; amount_clp: number; paid_on: string; confirmed_on: string | null };
    expect(expectation).toMatchObject({
      message_id: email.message_id,
      amount_clp: 654321,
      paid_on: "2093-08-07",
      confirmed_on: null,
    });

    // A later run sees its own synthesis as the ledger row for this mail — nothing doubles.
    const again = planFintualEmailBatch([email]);
    expect(again[0]!.duplicate_of).toBe(mov.id);
    expect(applyFintualEmailMovements(again)).toBe(0);
  });

  it("refuses to synthesize when several unpaired credits match", () => {
    let checkingId: number;
    try {
      checkingId = checkingAccountId();
    } catch {
      return;
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, 'vitest Reserva Amb', 0, datetime('now'), 'import:fintual|cert|key=vitest-reserva-amb')`
    ).run(group.id);
    createdAccounts.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);
    // Both AFTER the payment day — only forward-dated credits are candidates at all.
    for (const ymd of ["2026-08-08", "2026-08-10"]) {
      db.prepare(
        `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
         VALUES (?, 444555, 'clp', ?, 'vitest-ambiguous-credit')`
      ).run(checkingId, ymd);
      created.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);
    }

    const planned = planFintualEmailBatch([
      retiroPaid({ goal: "vitest Reserva Amb", amount_clp: 444555, units: "300.1", at: "2026-08-07T15:00:00Z" }),
    ]);
    expect(planned[0]!.requires_manual).toMatch(/several unpaired/);
    expect(planned[0]!.synthesized).toBeUndefined();
    expect(planned[0]!.from_account_id).toBeNull();
  });

  it("synthesizes on the month's last business day too", () => {
    try {
      checkingAccountId();
    } catch {
      return;
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, 'vitest Reserva EOM', 0, datetime('now'), 'import:fintual|cert|key=vitest-reserva-eom')`
    ).run(group.id);
    createdAccounts.push((db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id);

    // Paid Monday the 31st: the bank may post the credit on September 1st — the transfer is
    // still dated the 31st, and the bank row brings its posting day when it lands.
    const planned = planFintualEmailBatch([
      retiroPaid({ goal: "vitest Reserva EOM", amount_clp: 123456, units: "80.5", at: "2093-08-31T14:00:00Z" }),
    ]);
    expect(planned[0]!.requires_manual).toBeNull();
    expect(planned[0]!.synthesized).toBe(true);
    expect(planned[0]!.occurred_on).toBe("2093-08-31");
  });

  /** Goal account + one unpaired checking credit; returns null on a DB without a cuenta corriente. */
  function seedGoalAndCredit(
    slug: string,
    amount: number,
    creditYmd: string
  ): { checkingId: number; goalId: number; creditId: number } | null {
    let checkingId: number;
    try {
      checkingId = checkingAccountId();
    } catch {
      return null;
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!group) return null;
    db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
       VALUES (?, ?, 0, datetime('now'), ?)`
    ).run(group.id, `vitest Reserva ${slug}`, `import:fintual|cert|key=vitest-reserva-${slug}`);
    const goalId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    createdAccounts.push(goalId);
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, ?, 'clp', ?, ?)`
    ).run(checkingId, amount, creditYmd, `vitest-retiro-credit-${slug}`);
    const creditId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    created.push(creditId);
    return { checkingId, goalId, creditId };
  }

  function retiroMail(slug: string, amountClp: number, cuotas: string, at: string, messageId?: string) {
    return retiroPaid({
      goal: `vitest Reserva ${slug}`,
      amount_clp: amountClp,
      units: cuotas,
      at,
      ...(messageId ? { message_id: messageId } : {}),
    });
  }

  it("refuses a payload that carries the same mail twice", () => {
    // The 2026-08-31 incident: IMAP SINCE is day-granular, so the watermark message came back
    // in the next scan too. Both copies planned `promote <same credit>`; the second promote
    // threw and rolled back the batch on every run for four days. Ingest collapses copies by
    // Message-ID; the contract refuses a payload that still repeats one.
    const id = `<vitest-dup-${Date.now()}@example>`;
    const copy = retiroMail("dup", 100000, "68.0961", "2026-08-31T15:08:35Z", id);
    const parsed = brokerNotificationsKind.payload.safeParse({
      broker: "fintual",
      notifications: [copy, { ...copy }],
    });
    expect(parsed.success).toBe(false);
  });

  it("keeps two distinct same-day retiros of the same amount apart", () => {
    // Different Message-IDs are different events even when amount, cuotas and day coincide.
    const seeded = seedGoalAndCredit("twin", 100000, "2026-08-31");
    if (!seeded) return;
    const a = retiroMail("twin", 100000, "68.0961", "2026-08-31T15:08:35Z", `<vitest-twin-a-${Date.now()}>`);
    const b = retiroMail("twin", 100000, "68.0961", "2026-08-31T15:47:56Z", `<vitest-twin-b-${Date.now()}>`);

    const planned = planFintualEmailBatch([a, b]);
    expect(planned).toHaveLength(2);
    // Only one unpaired credit exists: the first mail claims it, and the second, whose days the bank's
    // documents cover, is a person's instead of promoting the same row (which would roll back both).
    expect(planned[0]!.promote_movement_id).toBe(seeded.creditId);
    expect(planned[0]!.requires_manual).toBeNull();
    expect(planned[1]!.requires_manual).toMatch(/list no credit of these pesos/);
    expect(applyFintualEmailMovements(planned)).toBe(1);
  });

  it("leaves a retiro for a person when the bank's documents of those days list no such credit", () => {
    const seeded = seedGoalAndCredit("covered", 50000, "2093-09-20"); // credit far away: unused
    if (!seeded) return;
    const read = db.prepare(`INSERT INTO bank_listing_reads (account_id, read_on, listed_from) VALUES (?, '2093-08-20', '2093-08-01')`).run(seeded.checkingId);
    try {
      const planned = planFintualEmailBatch([retiroMail("covered", 50000, "38.3214", "2093-08-07T15:49:25Z")]);
      expect(planned[0]!.requires_manual).toMatch(/list no credit/);
      expect(planned[0]!.synthesized).toBeUndefined();
    } finally {
      db.prepare(`DELETE FROM bank_listing_reads WHERE rowid = ?`).run(read.lastInsertRowid);
    }
  });

  it("never pairs a credit dated before the payment day", () => {
    // 2026-09-01: the $5x.xxx retiro's real bank leg was not imported yet, and the symmetric
    // window handed it an unrelated $5x.xxx credit from 2093-08-28 — which got rewritten in
    // place into a Fintual transfer. A wire cannot post before the fund paid it.
    const seeded = seedGoalAndCredit("early", 50000, "2093-08-28");
    if (!seeded) return;
    const planned = planFintualEmailBatch([
      retiroMail("early", 50000, "38.3214", "2093-09-01T15:49:25Z", `<vitest-early-${Date.now()}>`),
    ]);
    expect(planned[0]!.promote_movement_id).toBeUndefined();
    // With no forward-dated candidate the mail synthesizes its own transfer (a Tuesday: next
    // business day stays inside the month), and the 08-28 credit is left exactly as it was.
    expect(planned[0]!.synthesized).toBe(true);
    expect(applyFintualEmailMovements(planned)).toBe(1);
    const synthesized = db
      .prepare(`SELECT id FROM movements WHERE from_account_id = ? AND to_account_id = ?`)
      .get(seeded.goalId, seeded.checkingId) as { id: number };
    created.push(synthesized.id);
    const untouched = db
      .prepare(`SELECT account_id, from_account_id, note FROM movements WHERE id = ?`)
      .get(seeded.creditId) as { account_id: number; from_account_id: number | null; note: string };
    expect(untouched).toEqual({
      account_id: seeded.checkingId,
      from_account_id: null,
      note: "vitest-retiro-credit-early",
    });
  });

  it("recognises its own synthesis by Message-ID even when the ledger row moved", () => {
    // The synthetic table is UNIQUE on message_id; if the transfer were later re-dated outside
    // the ±5-day ledger match the importer must still see the mail as done, not re-insert.
    const seeded = seedGoalAndCredit("moved", 77777, "2093-09-20"); // credit far away: unused
    if (!seeded) return;
    const id = `<vitest-moved-${Date.now()}>`;
    const mail = retiroMail("moved", 77777, "55.5", "2093-08-04T15:00:00Z", id);
    const first = planFintualEmailBatch([mail]);
    expect(first[0]!.synthesized).toBe(true);
    expect(applyFintualEmailMovements(first)).toBe(1);
    const mov = db
      .prepare(`SELECT id FROM movements WHERE from_account_id = ? AND occurred_on = '2093-08-04'`)
      .get(seeded.goalId) as { id: number };
    created.push(mov.id);
    db.prepare(`UPDATE movements SET occurred_on = '2093-07-01' WHERE id = ?`).run(mov.id);

    const again = planFintualEmailBatch([mail]);
    expect(again[0]!.duplicate_of).toBe(mov.id);
    expect(applyFintualEmailMovements(again)).toBe(0);
  });

  /** Fintual CLP / USD balance accounts, reusing the test DB's when present. */
  function fintualBalanceAccounts(): { clp: number; usd: number } | null {
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number } | undefined;
    if (!group) return null;
    const mk = (name: string, importKey: string): number => {
      const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as { id: number } | undefined;
      if (existing) return existing.id;
      db.prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
         VALUES (?, ?, 0, datetime('now'), ?)`
      ).run(group.id, name, importKey);
      const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
      createdAccounts.push(id);
      return id;
    };
    return {
      clp: mk("vitest Fintual CLP", "import:panel|kind=clp|key=fintual_clp"),
      usd: mk("vitest Fintual USD", "import:panel|kind=usd|key=fintual_usd"),
    };
  }

  it("books «Recibimos tu depósito» as checking → Fintual CLP, once", () => {
    const accounts = fintualBalanceAccounts();
    if (!accounts) return;
    const mail = brokerNotification({
      kind: "deposit",
      subject: "Recibimos tu depósito",
      occurred_at: "2097-10-07T14:24:12Z",
      amount: 700000,
      currency: "clp",
    });
    const planned = planFintualEmailBatch([mail]);
    expect(planned[0]).toMatchObject({
      from_account_id: checkingAccountId(),
      to_account_id: accounts.clp,
      amount: 700000,
      currency: "clp",
      occurred_on: "2097-10-07",
      requires_manual: null,
      duplicate_of: null,
    });
    expect(applyFintualEmailMovements(planned)).toBe(1);
    const mov = db
      .prepare(`SELECT id FROM movements WHERE from_account_id = ? AND to_account_id = ? AND occurred_on = '2097-10-07'`)
      .get(checkingAccountId(), accounts.clp) as { id: number };
    created.push(mov.id);
    expect(planFintualEmailBatch([mail])[0]!.duplicate_of).toBe(mov.id);
  });

  it("takes the bank debit already imported as the deposit: the line becomes the transfer", () => {
    const accounts = fintualBalanceAccounts();
    if (!accounts) return;
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, -700000, 'clp', '2097-10-08', 'vitest debit')`
    ).run(checkingAccountId());
    const debitId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    created.push(debitId);
    const planned = planFintualEmailBatch([
      brokerNotification({ kind: "deposit", subject: "Recibimos tu depósito", occurred_at: "2097-10-07T20:00:00Z", amount: 700000, currency: "clp" }),
    ]);
    expect(planned[0]).toMatchObject({ requires_manual: null, promote_movement_id: debitId, occurred_on: "2097-10-07" });
  });

  it("books «Compraste dólares» as Fintual CLP → Fintual USD with the dollars as counter leg", () => {
    const accounts = fintualBalanceAccounts();
    if (!accounts) return;
    const mail = brokerNotification({
      kind: "wallet_funded",
      subject: "Compraste dólares",
      occurred_at: "2097-10-07T14:24:53Z",
      amount: 685.85,
      clp_amount: 700000,
      price: 984.46,
      currency: "usd",
    });
    const planned = planFintualEmailBatch([mail]);
    expect(planned[0]).toMatchObject({
      from_account_id: accounts.clp,
      to_account_id: accounts.usd,
      amount: 700000,
      currency: "clp",
      counter_amount: 685.85,
      counter_currency: "usd",
      flow_kind: "fx_exchange",
      requires_manual: null,
    });
    expect(applyFintualEmailMovements(planned)).toBe(1);
    const mov = db
      .prepare(`SELECT id, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency FROM movements WHERE from_account_id = ? AND to_account_id = ? AND occurred_on = '2097-10-07'`)
      .get(accounts.clp, accounts.usd) as { id: number; counter_amount: number; counter_currency: string };
    created.push(mov.id);
    expect(mov).toMatchObject({ counter_amount: 685.85, counter_currency: "usd" });
    expect(planFintualEmailBatch([mail])[0]!.duplicate_of).toBe(mov.id);
    // A mail missing the pesos is never booked at a guessed rate.
    const noPesos = planFintualEmailBatch([{ ...mail, message_id: "<vitest-no-pesos@test>", clp_amount: null }]);
    expect(noPesos[0]!.requires_manual).toMatch(/both the dollars and the pesos/);
  });

  it("maps the Invesco semiconductor fund to SOXQ and plans its account under Acciones when none exists", () => {
    expect(tickerFromFundName("Invesco PHLX Semiconductor ETF")).toBe("SOXQ");
    const accounts = fintualBalanceAccounts();
    if (!accounts) return;
    if (db.prepare(`SELECT 1 FROM accounts WHERE equity_ticker = 'SOXQ'`).get()) return;
    const buy = brokerNotification({
      kind: "buy",
      subject: "Invertiste US $814,71 dólares en 9,685542446 acciones de Invesco PHLX Semiconductor ETF",
      occurred_at: "2097-10-07T14:27:31Z",
      fund_name: "Invesco PHLX Semiconductor ETF",
      amount: 814.71,
      units: "9.685542446",
      currency: "usd",
    });
    // A broker's new stock is filed under Brokerage › Acciones, wherever its other stocks sit.
    const acciones = db.prepare(`SELECT slug FROM portfolio_groups WHERE slug = 'brokerage_acciones'`).get();
    if (!acciones) return;
    const planned = planFintualEmailBatch([buy]);
    expect(planned[0]).toMatchObject({
      from_account_id: accounts.usd,
      to_account_id: null,
      create_account: { ticker: "SOXQ", bucket_slug: "brokerage_acciones" },
      units_delta: "9.685542446",
      requires_manual: null,
    });
  });
  /**
   * 2026-11-27: a retiro paid into the cuenta vista was booked into the corriente because the
   * planner never read the «Destino Cuenta» number the mail prints.
   */
  describe("a retiro lands in the account its mail names", () => {
    const AT = "2097-11-27T14:08:40Z";

    function seedGoal(slug: string): number | null {
      const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number } | undefined;
      if (!group) return null;
      db.prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key)
         VALUES (?, ?, 0, datetime('now'), ?)`
      ).run(group.id, `vitest Reserva ${slug}`, `import:fintual|cert|key=vitest-reserva-${slug}`);
      const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
      createdAccounts.push(id);
      return id;
    }

    function vistaWithNumber(): { vista: number; number: string } | null {
      const vista = cartolaCashAccountIdOptional("cuenta_vista");
      if (vista == null || !checkingNumber) return null;
      return { vista, number: declarePesoNumber(vista, "9990002002") };
    }

    it("synthesizes the transfer into the cuenta vista when the mail prints its number", () => {
      const v = vistaWithNumber();
      const goal = v ? seedGoal("dest-vista") : null;
      if (!v || goal == null) return;
      const mail = retiroPaid({ goal: "vitest Reserva dest-vista", amount_clp: 100000, units: "75.2328", at: AT, destination_account: v.number });
      const [row] = planFintualEmailBatch([mail]);
      expect(row).toMatchObject({ from_account_id: goal, to_account_id: v.vista, synthesized: true, requires_manual: null });

      expect(applyFintualEmailMovements([row!])).toBe(1);
      const mov = db
        .prepare(`SELECT id, from_account_id, to_account_id FROM movements WHERE from_account_id = ? AND occurred_on = '2097-11-27'`)
        .get(goal) as { id: number; from_account_id: number; to_account_id: number };
      created.push(mov.id);
      expect(mov.to_account_id).toBe(v.vista);
      // The same mail read again is a duplicate of the row it wrote, never a second synthesis.
      expect(planFintualEmailBatch([mail])[0]!.duplicate_of).toBe(mov.id);
    });

    it("promotes the credit on the named account, not a same-amount credit on the other one", () => {
      const v = vistaWithNumber();
      const goal = v ? seedGoal("dest-promote") : null;
      if (!v || goal == null) return;
      const credit = (account: number, on: string) => {
        const id = Number(
          db
            .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 100000, 'clp', ?, 'vitest-retiro-dest-credit')`)
            .run(account, on).lastInsertRowid
        );
        created.push(id);
        return id;
      };
      const onVista = credit(v.vista, "2097-11-28");
      credit(checkingAccountId(), "2097-11-28");
      const mail = retiroPaid({ goal: "vitest Reserva dest-promote", amount_clp: 100000, units: "75.2328", at: AT, destination_account: v.number });
      const [row] = planFintualEmailBatch([mail]);
      expect(row).toMatchObject({ promote_movement_id: onVista, to_account_id: v.vista, requires_manual: null });

      expect(applyFintualEmailMovements([row!])).toBe(1);
      const promoted = db.prepare(`SELECT account_id, from_account_id, to_account_id FROM movements WHERE id = ?`).get(onVista);
      expect(promoted).toMatchObject({ account_id: null, from_account_id: goal, to_account_id: v.vista });
    });

    it("leaves a retiro for a person when the mail names no account or one nobody declared", () => {
      if (!seedGoal("dest-manual")) return;
      const base = { goal: "vitest Reserva dest-manual", amount_clp: 100000, units: "75.2328", at: AT };
      const none = planFintualEmailBatch([fintualRetiroPaid(base)]);
      expect(none[0]!.requires_manual).toMatch(/names no destination account/);
      expect(none[0]!.synthesized).toBeUndefined();
      const unknown = planFintualEmailBatch([retiroPaid({ ...base, destination_account: "9990009009" })]);
      expect(unknown[0]!.requires_manual).toMatch(/not in bank_account_numbers/);
    });
  });
});
