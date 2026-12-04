import { afterEach, describe, expect, it } from "vitest";
import { addCalendarMonths, addDaysIso } from "nw-tracker-contracts";
import { db } from "../db.js";
import { mergedOrder, withUpcomingIncoming } from "./upcomingIncoming.js";
import type { UpcomingIncomingDto, UpcomingNoteDto, UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { loadAllDeptoLedgers } from "../deptoLedgerFromMovements.js";
import { getAccountColorRgb } from "../chartColorRgb.js";
import { InputError } from "../inputError.js";
import { chileHolidaysCoveredThroughYear } from "../marketHolidays.js";
import { buildUpcomingPayments, UPCOMING_PAYMENTS_HORIZON_MONTHS } from "../upcomingPayments.js";
import { buildCalendarPayloadFor, calendarRange } from "./calendarPayload.js";
import { buildCalendarEvents, cardCloseEvents, laterCuotaEvents, paidEvents, pendingArrivalEvents } from "./calendarEvents.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { buildDashboardCcUpcomingPayments, openAndLatestClosedFacturacion } from "../dashboardCcUpcomingPayments.js";
import { billingDetailCacheForAccount } from "../ccBillingDetailCache.js";
import { createManualCcInstallmentPurchase } from "../ccInstallmentManual.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";

const TODAY = chileCalendarTodayYmd();
const MONTH = TODAY.slice(0, 7);

describe("calendar payload", () => {
  it("lists every «Próximos pagos» item as an event with the same key, date and amounts", () => {
    for (const unit of ["clp", "usd"] as const) {
      const upcoming = buildUpcomingPayments(TODAY, unit);
      const calendar = buildCalendarPayloadFor(unit, MONTH, UPCOMING_PAYMENTS_HORIZON_MONTHS, TODAY);
      const events = new Map(calendar.months.flatMap((m) => m.days.flatMap((d) => d.events)).map((e) => [e.key, e]));
      for (const month of upcoming.months) {
        for (const item of month.items) {
          const e = events.get(item.key);
          expect(e, item.key).toBeDefined();
          expect(e!.date).toBe(item.due_iso);
          expect(e!.amount).toEqual(item.amount);
          expect(e!.amount_in_unit).toBe(item.amount_in_unit);
          expect(e!.direction).toBe("out");
          expect(e!.counts_in_totals).toBe(true);
          expect(e!.status === "overdue").toBe(item.overdue);
        }
      }
    }
  });

  it("serves every day of each month, totals the counted events, and keeps past days to what happened on them", () => {
    const calendar = buildCalendarPayloadFor("clp", MONTH, 3, TODAY);
    expect(calendar.months.map((m) => m.month)).toEqual([MONTH, addCalendarMonths(MONTH, 1), addCalendarMonths(MONTH, 2)]);
    for (const m of calendar.months) {
      expect(m.days[0]!.date).toBe(`${m.month}-01`);
      let out = 0;
      for (const d of m.days) {
        if (d.date < TODAY) for (const e of d.events) expect(["paid", "done"]).toContain(e.status);
        for (const e of d.events) if (e.status === "paid" || e.status === "done") expect(e.counts_in_totals).toBe(false);
        const counted = d.events.filter((e) => e.counts_in_totals && e.direction === "out");
        expect(d.out_total).toBe(counted.reduce((a, e) => a + (e.amount_in_unit ?? 0), 0));
        for (const e of d.events) expect(e.kind).not.toBe("holiday");
        if (d.holidays.some((h) => h.calendar === "chile")) expect(d.bank_day).toBe(false);
        out += d.out_total;
      }
      expect(m.out_total).toBe(out);
    }
    for (const e of calendar.overdue) expect(e.status).toBe("overdue");
  });

  it("colours an event by what it is of: a card's close and payment, a loan's cuota, a place's bill, a declared payment", () => {
    const calendar = buildCalendarPayloadFor("clp", MONTH, UPCOMING_PAYMENTS_HORIZON_MONTHS, TODAY);
    const events = calendar.months.flatMap((m) => m.days.flatMap((d) => d.events));
    const closes = events.filter((e) => e.kind === "card_close");
    expect(closes.length).toBeGreaterThan(0);
    for (const e of closes) expect(e.color_rgb).toBe(getAccountColorRgb(Number(e.source.ref.split("|")[0])));
    for (const e of events) {
      if (e.kind === "card_payment" || e.kind === "mortgage" || e.kind === "bill" || e.kind === "declared_payment" || e.kind === "automatic_charge") {
        expect(e.color_rgb, e.key).not.toBeNull();
      }
      if (e.kind === "salary" || e.kind === "delivery") expect(e.color_rgb, e.key).toBeNull();
    }
  });

  it("keeps the month's payments made on their day: a card's payments, a loan's cuota, each once, never in what is left to pay", () => {
    // The last full month on file, read on its last day: every payment of that month is in the window.
    const month = addCalendarMonths(MONTH, -1);
    const lastDay = addDaysIso(`${MONTH}-01`, -1);
    const collected = { automatic: [], manual_recurring_paid: [] };
    const paid = paidEvents(lastDay, { from: `${month}-01`, to: lastDay }, collected);
    expect(paid.length).toBeGreaterThan(0);
    expect(new Set(paid.map((e) => e.key)).size).toBe(paid.length);
    for (const e of paid) {
      expect(e.status).toBe("paid");
      expect(e.direction).toBe("out");
      expect(e.counts_in_totals).toBe(false);
      expect(e.date >= `${month}-01` && e.date <= lastDay, e.key).toBe(true);
      expect(e.amount!.value).toBeGreaterThan(0);
    }
    expect(paid.some((e) => e.kind === "card_payment")).toBe(true);
    // Every loan payment of the month is one of them, at its pesos.
    for (const { loanAccountId, rows } of loadAllDeptoLedgers()) {
      for (const r of rows) {
        if (loanAccountId == null || r.occurred_on < `${month}-01` || r.occurred_on > lastDay || !(r.pago_clp > 0)) continue;
        const e = paid.find((x) => x.key === `paid|mortgage|${loanAccountId}|${r.cuota}|${r.occurred_on}`);
        expect(e?.amount).toEqual({ value: r.pago_clp, currency: "clp" });
      }
    }
    // A window that does not hold the month in progress has none.
    expect(paidEvents(lastDay, { from: `${MONTH}-01`, to: `${MONTH}-28` }, collected)).toEqual([]);
  });

  it("puts a later facturación's scheduled cuotas on its pay-by, as an estimate, and never on a month the card already has a bill in", () => {
    const horizonEnd = `${addCalendarMonths(MONTH, UPCOMING_PAYMENTS_HORIZON_MONTHS - 1)}-28`;
    const later = laterCuotaEvents(TODAY, { from: `${MONTH}-01`, to: horizonEnd });
    const upcoming = buildCalendarEvents(TODAY, { from: `${MONTH}-01`, to: horizonEnd }).events;
    for (const e of later) {
      expect(e.kind).toBe("card_payment");
      expect(e.amount_certainty).toBe("estimated");
      expect(e.detail?.kind).toBe("cuotas_only");
      const [accountId, month] = e.source.ref.split("|");
      const row = creditCardInstallmentsResponse(Number(accountId)).months.find((m) => m.month === month)!;
      expect(e.amount).toEqual({ value: row.total, currency: creditCardInstallmentsResponse(Number(accountId)).billing_currency });
      expect(e.date).toBe(row.pay_by_date);
      // The card's own «Próximos pagos» rows (closed and open facturación) are other billing months.
      expect(upcoming.some((u) => u.key === `card|${accountId}|${month}`), e.key).toBe(false);
    }
    expect(new Set(later.map((e) => e.key)).size).toBe(later.length);
  });

  it("puts a later facturación's scheduled cuotas on its close too, never in a total, and no amount on a later close with none", () => {
    const card = createTempCardMaster({ issuer: "santander", last4: "9931", key: "vitest-calendar-later-close" });
    try {
      createManualCcInstallmentPurchase(card, { purchase_date: TODAY, total_amount: 600_000, cuotas_totales: 6, merchant: "VITEST CALENDAR CUOTAS" });
      const range = { from: `${MONTH}-01`, to: `${addCalendarMonths(MONTH, 6)}-28` };
      const cuotas = new Map(laterCuotaEvents(TODAY, { from: range.from, to: `${addCalendarMonths(MONTH, 8)}-28` }).map((e) => [e.source.ref, e]));
      let fixtureCuotas = 0;
      for (const close of cardCloseEvents(TODAY, range)) {
        const [accountId, month] = close.source.ref.split("|");
        const { open } = openAndLatestClosedFacturacion(billingDetailCacheForAccount(Number(accountId)).facturaciones);
        if (open?.billing_month === month) continue;
        expect(close.counts_in_totals).toBe(false);
        const ledger = creditCardInstallmentsResponse(Number(accountId));
        const row = open ? ledger.months.find((m) => m.month === month && m.total > 0) : undefined;
        if (!row) {
          expect(close.amount, close.key).toBeNull();
          expect(close.detail).toEqual({ kind: "billing_month", month });
          continue;
        }
        if (Number(accountId) === card) fixtureCuotas += 1;
        expect(close.detail).toEqual({ kind: "cuotas_only", month });
        expect(close.amount_certainty).toBe("estimated");
        expect(close.amount).toEqual({ value: row.total, currency: ledger.billing_currency });
        // The same figure the pay-by row carries, when that pay-by is in the window.
        const payBy = cuotas.get(close.source.ref);
        if (payBy) expect(payBy.amount).toEqual(close.amount);
      }
      expect(fixtureCuotas).toBeGreaterThan(0);
    } finally {
      deleteTempCardMaster(card);
    }
  });

  it("shows an open facturación by its close until the close passes: the close carries the bill, the pay-by is not listed", () => {
    const keys = new Set(buildCalendarEvents(TODAY, calendarRange(MONTH, UPCOMING_PAYMENTS_HORIZON_MONTHS, TODAY)).events.map((e) => e.key));
    let open = 0;
    for (const m of buildDashboardCcUpcomingPayments().months) {
      for (const p of m.payments) {
        if (!p.row.is_open_month || p.row.close_date_iso < TODAY) continue;
        open += 1;
        expect(keys.has(`card_close|${p.account_id}|${p.row.billing_month}`), p.row.billing_month).toBe(true);
        expect(keys.has(`card|${p.account_id}|${p.row.billing_month}`), p.row.billing_month).toBe(false);
      }
    }
    expect(open).toBeGreaterThan(0);
  });

  it("names each calendar's holidays on their days, in the calendar order (the test person shows all three)", () => {
    const calendar = buildCalendarPayloadFor("clp", "2027-09", 1, "2027-09-01");
    const holidays = calendar.months[0]!.days.filter((d) => d.holidays.length > 0).map((d) => [d.date, d.holidays.map((h) => `${h.calendar}:${h.key}`)]);
    expect(holidays).toEqual([
      ["2027-09-06", ["nyse:us_labor_day", "us_bank:us_labor_day"]],
      ["2027-09-17", ["chile:national_holidays_extra_day"]],
      ["2027-09-18", ["chile:independence_day"]],
      ["2027-09-19", ["chile:army_day"]],
    ]);
    const friday = calendar.months[0]!.days.find((d) => d.date === "2027-09-17")!;
    expect(friday.weekday).toBe(5);
    expect(friday.bank_day).toBe(false);
    // A US-only holiday leaves Chile's bank day alone.
    expect(calendar.months[0]!.days.find((d) => d.date === "2027-09-06")!.bank_day).toBe(true);
  });

  it("refuses a window before the current month, too long, or past the holiday list", () => {
    expect(() => calendarRange(addCalendarMonths(MONTH, -1), 6, TODAY)).toThrow(InputError);
    expect(() => calendarRange(MONTH, 13, TODAY)).toThrow(InputError);
    expect(() => calendarRange(MONTH, 0, TODAY)).toThrow(InputError);
    expect(() => calendarRange(`${chileHolidaysCoveredThroughYear()}-12`, 2, `${chileHolidaysCoveredThroughYear()}-12-01`)).toThrow(
      InputError
    );
  });

});

describe("calendar and «Próximos pagos»: pending arrivals", () => {
  const REF = "<vitest-cal-arrival-";
  function insertArrival(tag: string, o: { amount: number; expectedOn: string; final: boolean }): number {
    db.prepare(
      `INSERT INTO pending_arrivals (source, source_ref, requested_at, from_label, amount, currency, amount_final, expected_on, expected_on_stated, state)
       VALUES ('manual', ?, ?, 'vitest Cal Goal', ?, 'clp', ?, ?, 1, 'pending')`
    ).run(`${REF}${tag}>`, `${TODAY}T12:00:00Z`, o.amount, o.final ? 1 : 0, o.expectedOn);
    return (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
  }
  afterEach(() => {
    db.prepare(`DELETE FROM pending_arrivals WHERE source_ref LIKE ?`).run(`${REF}%`);
  });

  it("makes each pending arrival an event: money in, on its day, late ones on today", () => {
    const soon = insertArrival("soon", { amount: 123_456, expectedOn: addDaysIso(TODAY, 3), final: true });
    const late = insertArrival("late", { amount: 7_890, expectedOn: addDaysIso(TODAY, -2), final: false });
    const range = calendarRange(MONTH, 2, TODAY);
    const events = new Map(pendingArrivalEvents(TODAY, range).map((e) => [e.key, e]));
    const s = events.get(`arrival|${soon}`)!;
    expect(s).toMatchObject({ kind: "arrival", direction: "in", date: addDaysIso(TODAY, 3), amount: { value: 123_456, currency: "clp" } });
    expect(s.amount_certainty).toBe("expected");
    const l = events.get(`arrival|${late}`)!;
    expect(l.status).toBe("late");
    expect(l.amount_certainty).toBe("estimated");

    const calendar = buildCalendarPayloadFor("clp", MONTH, 2, TODAY);
    const todayDay = calendar.months[0]!.days.find((d) => d.date === TODAY)!;
    expect(todayDay.events.map((e) => e.key)).toContain(`arrival|${late}`);
    expect(calendar.overdue.map((e) => e.key)).not.toContain(`arrival|${late}`);
  });

  it("names an arrival's source by its app name, a broker cash account by the label the mail printed", () => {
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    const insertAccount = db.prepare(
      `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`
    );
    const goal = Number(insertAccount.run(group.id, "vitest Cal Reserva", null).lastInsertRowid);
    const cash = Number(insertAccount.run(group.id, "vitest Cal Broker USD", null).lastInsertRowid);
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'vitest-cal|usd')`).run(cash);
    const to = Number(insertAccount.run(group.id, "vitest Cal Corriente", null).lastInsertRowid);
    try {
      const arrivalFrom = (tag: string, from: number, label: string): number => {
        const id = insertArrival(tag, { amount: 40_000, expectedOn: TODAY, final: true });
        db.prepare(`UPDATE pending_arrivals SET from_account_id = ?, to_account_id = ?, from_label = ? WHERE id = ?`).run(from, to, label, id);
        return id;
      };
      const retiro = arrivalFrom("retiro", goal, "vitest Cal Reserva · Fondo Sintético Serie A");
      const wire = arrivalFrom("wire", cash, "Fintual · Retiro de US$100");
      const events = new Map(pendingArrivalEvents(TODAY, calendarRange(MONTH, 1, TODAY)).map((e) => [e.key, e]));
      expect(events.get(`arrival|${retiro}`)).toMatchObject({ name: "vitest Cal Corriente", detail: { kind: "arrival", from_label: "vitest Cal Reserva" } });
      expect(events.get(`arrival|${wire}`)).toMatchObject({ detail: { kind: "arrival", from_label: "Fintual · Retiro de US$100" } });
      const empty = { schema_version: 0, unit: "clp", months: [] } as unknown as UpcomingPaymentsDto;
      const incoming = withUpcomingIncoming(empty, TODAY, "clp").months.flatMap((m) => m.incoming);
      expect(incoming.find((i) => i.key === `arrival|${retiro}`)?.name).toBe("vitest Cal Reserva");
      expect(incoming.find((i) => i.key === `arrival|${wire}`)?.name).toBe("Fintual · Retiro de US$100");
    } finally {
      db.prepare(`DELETE FROM pending_arrivals WHERE source_ref LIKE ?`).run(`${REF}%`);
      db.prepare(`DELETE FROM account_roles WHERE account_id = ?`).run(cash);
      db.prepare(`DELETE FROM accounts WHERE id IN (?, ?, ?)`).run(goal, cash, to);
    }
  });

  it("lists arrivals in the home tile's month as incoming, outside the month's total", () => {
    const soon = insertArrival("tile", { amount: 50_000, expectedOn: TODAY, final: true });
    const base = buildUpcomingPayments(TODAY, "clp");
    const tile = withUpcomingIncoming(base, TODAY, "clp");
    const month = tile.months.find((m) => m.pay_month === MONTH)!;
    expect(month.incoming.map((i) => i.key)).toContain(`arrival|${soon}`);
    expect(month.incoming.find((i) => i.key === `arrival|${soon}`)).toMatchObject({ kind: "arrival", status: "today", amount_in_unit: 50_000 });
    const baseTotal = base.months.find((m) => m.pay_month === MONTH)?.total ?? 0;
    expect(month.total).toBe(baseTotal);
    expect(buildCalendarEvents(TODAY, calendarRange(MONTH, 1, TODAY)).events.some((e) => e.key === `arrival|${soon}`)).toBe(true);
  });

  it("orders a month's payments and money coming in as one list: past due first, then by day, money in first on a day", () => {
    const payment = (key: string, due: string, overdue = false) =>
      ({ key, due_iso: due, overdue }) as unknown as UpcomingPaymentsDto["months"][number]["items"][number];
    const incoming = (key: string, date: string, status: UpcomingIncomingDto["status"] = "upcoming") =>
      ({ key, date, status }) as unknown as UpcomingIncomingDto;
    const order = mergedOrder(
      [payment("card-10", "2026-12-10"), payment("hoa-20", "2026-12-20"), payment("card-old", "2026-11-28", true), payment("div-11", "2026-12-11")],
      [incoming("salary-30", "2026-12-30"), incoming("arrival-11", "2026-12-11"), incoming("arrival-late", "2026-11-29", "late")]
    );
    expect(order.map((r) => r.key)).toEqual(["card-old", "arrival-late", "card-10", "arrival-11", "div-11", "hoa-20", "salary-30"]);
    expect(order.find((r) => r.key === "salary-30")!.kind).toBe("incoming");
  });

  it("puts a month's card closes and deliveries in the tile as notes, after the day's payments and outside its total", () => {
    const base = buildUpcomingPayments(TODAY, "clp");
    const tile = withUpcomingIncoming(base, TODAY, "clp");
    const calendarKeys = new Set(buildCalendarEvents(TODAY, calendarRange(MONTH, UPCOMING_PAYMENTS_HORIZON_MONTHS, TODAY)).events.map((e) => e.key));
    let closes = 0;
    for (const m of tile.months) {
      for (const n of m.notes) {
        expect(["card_close", "delivery"]).toContain(n.kind);
        expect(calendarKeys.has(n.key), n.key).toBe(true);
        if (n.kind === "card_close") closes += 1;
      }
      expect(m.order.filter((r) => r.kind === "note").map((r) => r.key).sort()).toEqual(m.notes.map((n) => n.key).sort());
      expect(m.total).toBe(base.months.find((b) => b.pay_month === m.pay_month)?.total ?? 0);
    }
    expect(closes).toBeGreaterThan(0);
    const note = (key: string, date: string, status = "upcoming") => ({ key, date, status }) as unknown as UpcomingNoteDto;
    const payment = (key: string, due: string) => ({ key, due_iso: due, overdue: false }) as unknown as UpcomingPaymentsDto["months"][number]["items"][number];
    const order = mergedOrder([payment("card-10", "2026-12-10")], [], [note("close-10", "2026-12-10"), note("parcel-late", "2026-12-03", "late")]);
    expect(order.map((r) => r.key)).toEqual(["parcel-late", "card-10", "close-10"]);
    // Past-due money leads a late parcel, even one late since an earlier day.
    const overdue = { key: "card-overdue", due_iso: "2026-12-04", overdue: true } as unknown as UpcomingPaymentsDto["months"][number]["items"][number];
    const late = { key: "arrival-late", date: "2026-12-04", status: "late" } as unknown as UpcomingIncomingDto;
    const pastDue = mergedOrder([overdue], [late], [note("parcel-late", "2026-12-01", "late")]);
    expect(pastDue.map((r) => r.key)).toEqual(["arrival-late", "card-overdue", "parcel-late"]);
  });
});
