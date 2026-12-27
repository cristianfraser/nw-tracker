/**
 * Utility bills (`utility.bill`): an electricity, gas, water or internet bill, or a building's
 * gastos comunes statement, read from the provider's mail becomes the real-estate page's bill row
 * for its place — once, and only once the card or checking charge that paid it is in. Nothing that
 * has not happened appears on the page.
 *
 * Each bill is stored once (`utility_bills`, keyed by provider + bill number); a resend that states
 * anything else is a conflict and stores nothing — except a period or announced next period one send
 * leaves out (ENEL's period is read from the bill before it, outside a short fetch window), which a
 * send that has it fills in; a bill still without a period takes the one its stored predecessor
 * announced (`fillAnnouncedPeriods`). Every bill not settled yet is followed on each send after it
 * stores, and by the `utility_bills_settle` task (`settleUtilityBills`):
 *  - its supply's place comes from `utility_service_accounts` (provider + the account number as
 *    printed, compared without punctuation or leading zeros). An unmapped supply writes nothing.
 *  - its charge (`pickUtilityBillCharge`) is the one whole purchase among the lines the page pairs
 *    bills with (`loadGastosLinesForRealEstateMatching`) of exactly the bill's pesos, whose merchant
 *    is the kind's (`merchantMatchesExpectation`), dated from the issue day through the end of its
 *    window (`chargeWindowEnd`: due + 20 days; a gastos comunes statement, paid by transfer later
 *    in the month, its issue day + 35). A transfer whose mail names its counterparty must be paying
 *    someone else than the client's own accounts; among several, those whose counterparty is the
 *    place's are kept. Several → ambiguous; none → waiting, and overdue 5 days past the window.
 *  - a charge no bill row holds yet → a bill row created from it (`assignPurchaseToRealEstateExpense`)
 *    in the bill's month (`utilityBillMonth`) with the consumption; a charge already filed under a
 *    bill by hand → that bill's consumption filled when empty. A bill row of another place, kind or
 *    amount, or a different consumption already stored, is a conflict: never overwritten.
 * A bill that created or filled its row is settled and never followed again (a row deleted by hand
 * afterwards is not written back).
 *
 * A place that receives gastos comunes statements also has its payments to the building checked
 * the other way (`unbilledHoaPayments`): a gastos comunes payment no bill row holds, made since its
 * first statement and more than `UNBILLED_HOA_PAYMENT_GRACE_DAYS` ago, is listed — the statement
 * for its month never arrived. Nothing is written for it.
 */
import { createHash } from "node:crypto";
import {
  announcedPeriodFor,
  type IngestConflictEntry,
  type UtilityBill,
  type UtilityBillApplyDetails,
  type UtilityBillOutcome,
  type UtilityBillPayload,
  type UtilityBillSettlement,
  type UtilityService,
} from "nw-tracker-contracts";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { IngestConflict, storeOnce } from "./ingestReceiver.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import { lineAmount } from "./lineMoney.js";
import {
  assignPurchaseToRealEstateExpense,
  loadExpectationById,
  loadGastosLinesForRealEstateMatching,
  updateRealEstateExpenseConsumption,
  updateRealEstateExpenseMonthsCovered,
  linePesos,
} from "./realEstateExpenseMatching.js";
import { BILL_LINKS_SQL } from "./flows/flowLinks.js";
import { merchantMatchesExpectation, type RealEstateBillKind } from "./realEstateExpenseMerchants.js";
import { addCalendarMonths, normalizeCheckDigitId, daysBetweenIso } from "nw-tracker-contracts";

/** How long after its due day a bill's charge may still be dated. */
export const UTILITY_BILL_CHARGE_GRACE_DAYS = MATCH_WINDOWS.utility_bill_charge.daysAfter;
/** A gastos comunes statement's charge (a transfer later in the month) may be dated this long after its issue day. */
export const HOA_CHARGE_WINDOW_DAYS = MATCH_WINDOWS.hoa_bill_charge.daysAfter;
/** Past its charge window by this many days with no charge, a bill is reported overdue. */
export const UTILITY_BILL_OVERDUE_DAYS = MATCH_WINDOWS.utility_bill_overdue.daysAfter;
/** A gastos comunes payment with no statement is reported once this old. */
export const UNBILLED_HOA_PAYMENT_GRACE_DAYS = MATCH_WINDOWS.unbilled_hoa_payment_grace.daysBefore;

/** The real-estate bill kind each service is filed under. */
export const UTILITY_SERVICE_KIND: Record<UtilityService, RealEstateBillKind> = {
  electricity: "electricidad",
  gas: "gas",
  water: "water",
  internet: "internet",
  hoa: "gastos_comunes",
};

/** The charge of a utility bill lands this many months after its bill month (see `utilityBillMonth`). */
const UTILITY_CHARGE_MONTH_LAG = 1;
if (UTILITY_CHARGE_MONTH_LAG > MATCH_WINDOWS.real_estate_bill_purchase.daysAfter) {
  throw new Error("The utility bill month lag is outside the real-estate bill/purchase window (MATCH_WINDOWS)");
}

/**
 * The bill's month on the page: the month it charges consumption for. Bills are issued just after
 * their period closes — ENEL's monthly period closes on the 1st–5th and the bill goes out a few days
 * later; Metrogas's two-month period closes on the 23rd–25th and the bill goes out that week — so it
 * is the month of the period's last day when that day falls in the month's second half, else the
 * month before (the period's last day, or the issue day when the period is not printed). The charge
 * then lands in that month's next month (`UTILITY_CHARGE_MONTH_LAG`), inside the bill/purchase window
 * the page reads from `MATCH_WINDOWS.real_estate_bill_purchase`.
 */
export function utilityBillMonth(b: Pick<UtilityBill, "period_to" | "issued_on">): string {
  const day = b.period_to ?? b.issued_on;
  const ym = day.slice(0, 7);
  return Number(day.slice(8, 10)) >= 15 ? ym : addCalendarMonths(ym, -1);
}

/** Average length of a month in days, to count the months a billing period spans. */
const DAYS_PER_MONTH = 365.25 / 12;

/**
 * Months a bill pays for, from its printed period: a two-month gas period covers 2, a monthly bill
 * 1. Without a period, 1. The page spreads the bill over them, ending at its bill month.
 */
export function utilityBillMonthsCovered(b: Pick<UtilityBill, "period_from" | "period_to">): number {
  if (b.period_from == null || b.period_to == null) return 1;
  const days = daysBetweenIso(b.period_from, b.period_to) + 1;
  if (days < 1) {
    throw new Error(`utility bill period ${b.period_from}..${b.period_to} is not a period`);
  }
  return Math.max(1, Math.round(days / DAYS_PER_MONTH));
}

/** A line's pesos when it happened in pesos (a bill is stated in pesos); null for a line in another currency. */
function linePesosNative(l: Pick<FlowCcExpenseLineRow, "amount">): number | null {
  const a = lineAmount(l);
  return a.currency === "clp" ? a.value : null; // convention-ok: a utility bill is matched against a peso line
}

/** The day a gastos line's charge happened. */
const lineDay = (l: Pick<FlowCcExpenseLineRow, "purchase_on" | "occurred_on">) => l.purchase_on ?? l.occurred_on;

/** The last day a bill's charge may be dated. */
export function chargeWindowEnd(bill: Pick<UtilityBill, "issued_on" | "due_on" | "service">): string {
  return bill.service === "hoa"
    ? chileCalendarAddDays(bill.issued_on, HOA_CHARGE_WINDOW_DAYS)
    : chileCalendarAddDays(bill.due_on, UTILITY_BILL_CHARGE_GRACE_DAYS);
}

/**
 * Whether a line pays the place's `kind`, by the bank's name for it; a transfer whose mail names
 * its counterparty must be paying someone else (not between the client's own accounts).
 */
function linePaysKind(l: FlowCcExpenseLineRow, comunidadPatterns: string | null, kind: RealEstateBillKind): boolean {
  if (l.transfer_counterparty && l.transfer_counterparty.direction !== "out") return false;
  return merchantMatchesExpectation(comunidadPatterns, kind, l.merchant ?? l.merchant_key);
}

/** A transfer whose mail names the place's counterparty for `kind`. */
function counterpartyIsKinds(l: FlowCcExpenseLineRow, comunidadPatterns: string | null, kind: RealEstateBillKind): boolean {
  const name = l.transfer_counterparty?.name;
  return name != null && merchantMatchesExpectation(comunidadPatterns, kind, name);
}

export type UtilityChargePick =
  | { kind: "one"; line: FlowCcExpenseLineRow }
  | { kind: "none" }
  | { kind: "ambiguous"; purchase_keys: string[] };

/** The charge that paid a bill among `lines` (see the module doc); `excluded` keys are taken. */
export function pickUtilityBillCharge(
  bill: Pick<UtilityBill, "amount" | "issued_on" | "due_on" | "service">,
  comunidadPatterns: string | null,
  lines: readonly FlowCcExpenseLineRow[],
  excluded: ReadonlySet<string>
): UtilityChargePick {
  const kind = UTILITY_SERVICE_KIND[bill.service];
  const last = chargeWindowEnd(bill);
  let candidates = lines.filter(
    (l) =>
      !excluded.has(l.purchase_key) &&
      Math.round(linePesosNative(l) ?? Number.NaN) === bill.amount &&
      lineDay(l) >= bill.issued_on &&
      lineDay(l) <= last &&
      linePaysKind(l, comunidadPatterns, kind)
  );
  const named = candidates.filter((l) => counterpartyIsKinds(l, comunidadPatterns, kind));
  if (named.length > 0) candidates = named;
  const keys = [...new Set(candidates.map((l) => l.purchase_key))];
  if (keys.length === 0) return { kind: "none" };
  if (keys.length > 1) return { kind: "ambiguous", purchase_keys: keys.sort() };
  return { kind: "one", line: candidates[0]! };
}

type StoredBillRow = {
  provider: string;
  bill_number: string;
  service: UtilityService;
  service_account: string;
  issued_on: string;
  amount: number;
  due_on: string;
  period_from: string | null;
  period_to: string | null;
  next_period_from: string | null;
  next_period_to: string | null;
  kwh: number | null;
  m3: number | null;
  estimated_reading: number | null;
  message_id: string;
  expense_entry_id: number | null;
  settled_at: string | null;
};

/**
 * What a bill states, without its provenance or its periods: two mails of one bill must state the
 * same. The period and the announced next period are compared apart — a feeder may know them on
 * one send and not on another (ENEL's period comes from the previous bill, which a short fetch
 * window leaves out; a bill stored by a v1 send carries no next period).
 */
function contentHash(b: Omit<UtilityBill, "message_id">): string {
  return createHash("sha256")
    .update(
      JSON.stringify([b.service, b.service_account, b.issued_on, b.amount, b.due_on, b.kwh, b.m3, b.estimated_reading])
    )
    .digest("hex");
}

function storedAsBill(r: StoredBillRow): UtilityBill {
  return {
    provider: r.provider,
    service: r.service,
    service_account: r.service_account,
    bill_number: r.bill_number,
    issued_on: r.issued_on,
    amount: r.amount,
    due_on: r.due_on,
    period_from: r.period_from,
    period_to: r.period_to,
    next_period: r.next_period_from == null || r.next_period_to == null ? null : { from: r.next_period_from, to: r.next_period_to },
    kwh: r.kwh,
    m3: r.m3,
    estimated_reading: r.estimated_reading == null ? null : r.estimated_reading === 1,
    message_id: r.message_id,
  };
}

type Place = { id: number; slug: string; comunidad_patterns: string | null };

/** provider|normalized account → the place its supply belongs to. */
function loadServicePlaces(): Map<string, Place> {
  const rows = db
    .prepare(
      `SELECT u.provider, u.service_account, a.id, a.slug, a.comunidad_merchant_patterns AS comunidad_patterns
       FROM utility_service_accounts u
       JOIN expense_accounts a ON a.id = u.expense_account_id
       JOIN expense_groups g ON g.id = a.group_id
       WHERE g.slug = 'real_estate'`
    )
    .all() as ({ provider: string; service_account: string } & Place)[];
  const out = new Map<string, Place>();
  for (const r of rows) {
    const key = `${r.provider}|${normalizeCheckDigitId(r.service_account)}`;
    const prev = out.get(key);
    if (prev && prev.id !== r.id) throw new Error(`utility account ${r.provider} ${r.service_account} names two places`);
    out.set(key, { id: r.id, slug: r.slug, comunidad_patterns: r.comunidad_patterns });
  }
  return out;
}


const COLUMNS = [
  "provider", "bill_number", "service", "service_account", "issued_on", "amount", "due_on",
  "period_from", "period_to", "next_period_from", "next_period_to", "kwh", "m3", "estimated_reading", "message_id",
] as const;

/**
 * Stores the new bills; a bill already stored with other content refuses the whole payload
 * (`IngestConflict`). A period or an announced next period one send lacked is filled from one that
 * has it (a send without them says nothing about them); then each bill still without a period takes
 * the one its stored predecessor announced ({@link fillAnnouncedPeriods}).
 */
export function storeUtilityBills(bills: readonly UtilityBill[]): { new_bills: number } {
  const existing = db.prepare(`SELECT * FROM utility_bills WHERE provider = ? AND bill_number = ?`);
  const insert = db.prepare(
    `INSERT INTO utility_bills (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((c) => `@${c}`).join(", ")})`
  );
  const setPeriod = db.prepare(`UPDATE utility_bills SET period_from = ?, period_to = ? WHERE provider = ? AND bill_number = ?`);
  const setNext = db.prepare(`UPDATE utility_bills SET next_period_from = ?, next_period_to = ? WHERE provider = ? AND bill_number = ?`);
  // Two copies of one bill: the lower message id is the one kept, whichever was read first.
  const setMail = db.prepare(`UPDATE utility_bills SET message_id = ? WHERE provider = ? AND bill_number = ? AND message_id > ?`);
  const span = (p: { from: string; to: string } | null) => (p == null ? null : `${p.from}|${p.to}`);
  const comparable = (b: UtilityBill) => ({
    content: contentHash(b),
    period: b.period_from == null ? null : `${b.period_from}|${b.period_to}`,
    next_period: span(b.next_period),
  });
  return db.transaction(() => {
    const { added } = storeOnce(bills, {
      table: "utility_bills",
      key: (b) => `${b.provider}|${b.bill_number}`,
      load(b) {
        const old = existing.get(b.provider, b.bill_number) as StoredBillRow | undefined;
        return old ? comparable(storedAsBill(old)) : undefined;
      },
      row: comparable,
      insert: ({ next_period, ...b }) =>
        void insert.run({
          ...b,
          next_period_from: next_period?.from ?? null,
          next_period_to: next_period?.to ?? null,
          estimated_reading: b.estimated_reading == null ? null : b.estimated_reading ? 1 : 0,
        }),
      fill(stored, b) {
        setMail.run(b.message_id, b.provider, b.bill_number, b.message_id);
        // A send that lacks a span says nothing about it; one that has it fills a stored row without.
        const filled: string[] = [];
        if (b.period_from == null) filled.push("period");
        else if (stored.period == null) {
          setPeriod.run(b.period_from, b.period_to, b.provider, b.bill_number);
          filled.push("period");
        }
        if (b.next_period == null) filled.push("next_period");
        else if (stored.next_period == null) {
          setNext.run(b.next_period.from, b.next_period.to, b.provider, b.bill_number);
          filled.push("next_period");
        }
        return filled;
      },
    });
    fillAnnouncedPeriods(bills);
    return { new_bills: added };
  })();
}

/**
 * The period of a stored bill that prints none, from the bill before it of the same provider and
 * supply (`announcedPeriodFor`, the feeder's `withAnnouncedPeriods` rule): looked at for each bill
 * of the send and for the stored bill right after it, so the predecessor and its successor may
 * arrive in either order and in different sends. Only pairs with a bill of this send are judged: a
 * next period that does not follow refuses the send (`IngestConflict`), as the feeder refuses it
 * when both bills are in one window.
 */
function fillAnnouncedPeriods(bills: readonly UtilityBill[]): void {
  const load = db.prepare(`SELECT * FROM utility_bills WHERE provider = ? AND bill_number = ?`);
  const before = db.prepare(
    `SELECT * FROM utility_bills WHERE provider = ? AND service_account = ? AND issued_on < ?
     ORDER BY issued_on DESC, bill_number DESC LIMIT 1`
  );
  const after = db.prepare(
    `SELECT * FROM utility_bills WHERE provider = ? AND service_account = ? AND issued_on > ?
     ORDER BY issued_on, bill_number LIMIT 1`
  );
  const setPeriod = db.prepare(
    `UPDATE utility_bills SET period_from = ?, period_to = ? WHERE provider = ? AND bill_number = ? AND period_from IS NULL`
  );
  const conflicts: IngestConflictEntry[] = [];
  const judge = (previous: StoredBillRow | undefined, cur: StoredBillRow | undefined) => {
    if (!previous || !cur || cur.period_from != null) return;
    const bill = storedAsBill(cur);
    const p = announcedPeriodFor(storedAsBill(previous), bill);
    if (p.kind === "period") setPeriod.run(p.from, p.to, cur.provider, cur.bill_number);
    else if (p.kind === "does_not_follow") {
      conflicts.push({ at: `utility_bills:${cur.provider}|${cur.bill_number}`, fields: ["next_period"], message: p.message });
    }
  };
  const sorted = [...bills].sort((a, b) => a.issued_on.localeCompare(b.issued_on));
  for (const b of sorted) {
    const cur = load.get(b.provider, b.bill_number) as StoredBillRow | undefined;
    if (!cur) throw new Error(`utility bill ${b.provider} ${b.bill_number} was not stored`);
    judge(before.get(cur.provider, cur.service_account, cur.issued_on) as StoredBillRow | undefined, cur);
    judge(cur, after.get(cur.provider, cur.service_account, cur.issued_on) as StoredBillRow | undefined);
  }
  if (conflicts.length > 0) {
    throw new IngestConflict(conflicts.length === 1 ? conflicts[0]!.message : `${conflicts.length} bills announce periods that do not follow`, conflicts);
  }
}

/**
 * `utility.bill`: stores the send's bills ({@link storeUtilityBills}), then follows every stored
 * one ({@link settleUtilityBills}) — a send does what the `utility_bills_settle` task does, after
 * storing its mails.
 */
export function applyUtilityBills(
  payload: UtilityBillPayload,
  opts: { todayYmd?: string } = {}
): UtilityBillApplyDetails {
  const stored = storeUtilityBills(payload.bills);
  return { received: payload.bills.length, new_bills: stored.new_bills, ...settleUtilityBills(opts) };
}

/**
 * Works over the stored bills only, whatever a send carried: follows every unsettled bill (its
 * charge's window, `overdue` 5 days past it, by `todayYmd`) and lists the gastos comunes payments
 * no statement accounts for (more than 10 days before `todayYmd`). Run by every send after it
 * stores, and by the `utility_bills_settle` task after the bank imports.
 */
export function settleUtilityBills(opts: { todayYmd?: string } = {}): UtilityBillSettlement {
  const todayYmd = opts.todayYmd ?? chileCalendarTodayYmd();
  const pending = db
    .prepare(`SELECT * FROM utility_bills WHERE settled_at IS NULL ORDER BY issued_on, provider, bill_number`)
    .all() as StoredBillRow[];
  const details: UtilityBillSettlement = { bills: [], unbilled_hoa_payments: [] };
  const places = loadServicePlaces();
  const hoaPlaces = firstHoaStatementByPlace(places);
  if (pending.length === 0 && hoaPlaces.size === 0) return details;

  let lines = loadGastosLinesForRealEstateMatching();
  const linkOfKey = () =>
    new Map(
      (db.prepare(`SELECT purchase_key, expense_entry_id FROM ${BILL_LINKS_SQL} ORDER BY expense_entry_id`).all() as {
        purchase_key: string;
        expense_entry_id: number;
      }[]).map((r) => [r.purchase_key, r.expense_entry_id])
    );
  let links = linkOfKey();
  // Bill rows another utility bill created or filled: their charges are taken.
  const claimedEntries = new Set(
    (db.prepare(`SELECT expense_entry_id FROM utility_bills WHERE expense_entry_id IS NOT NULL`).all() as {
      expense_entry_id: number;
    }[]).map((r) => r.expense_entry_id)
  );
  const settle = db.prepare(
    `UPDATE utility_bills SET expense_entry_id = ?, settled_at = datetime('now') WHERE provider = ? AND bill_number = ?`
  );
  // Charges a waiting statement could still take: not reported as unbilled.
  const followedKeys = new Set<string>();

  for (const row of pending) {
    const bill = storedAsBill(row);
    const kind = UTILITY_SERVICE_KIND[bill.service];
    const place = places.get(`${bill.provider}|${normalizeCheckDigitId(bill.service_account)}`) ?? null;
    const report = (
      outcome: UtilityBillOutcome,
      extra: { expense_entry_id?: number | null; purchase_key?: string | null; message?: string | null } = {}
    ) =>
      details.bills.push({
        provider: bill.provider,
        bill_number: bill.bill_number,
        issued_on: bill.issued_on,
        amount: bill.amount,
        outcome,
        place: place?.slug ?? null,
        bill_month: utilityBillMonth(bill),
        expense_entry_id: extra.expense_entry_id ?? null,
        purchase_key: extra.purchase_key ?? null,
        message: extra.message ?? null,
      });

    if (bill.amount === 0) {
      settle.run(null, bill.provider, bill.bill_number);
      report("nothing_to_pay");
      continue;
    }
    if (!place) {
      report("unmapped", { message: `no place for ${bill.provider} account ${bill.service_account} (utility_service_accounts)` });
      continue;
    }
    const excluded = new Set(
      [...links].filter(([, entry]) => claimedEntries.has(entry)).map(([key]) => key)
    );
    let pick = pickUtilityBillCharge(bill, place.comunidad_patterns, lines, excluded);
    if (pick.kind === "ambiguous") {
      // Several charges fit (a bill paid twice, the second refunded): one already filed under a bill
      // is the bill's — the row it is filed under is then checked like any linked charge.
      const filed = pick.purchase_keys.filter((k) => links.has(k));
      const line = filed.length === 1 ? lines.find((l) => l.purchase_key === filed[0]) : undefined;
      if (line) pick = { kind: "one", line };
    }
    if (pick.kind === "ambiguous") {
      for (const k of pick.purchase_keys) followedKeys.add(k);
      report("ambiguous", { message: `charges ${pick.purchase_keys.join(", ")}` });
      continue;
    }
    if (pick.kind === "none") {
      const overdue = todayYmd > chileCalendarAddDays(chargeWindowEnd(bill), UTILITY_BILL_OVERDUE_DAYS);
      report(overdue ? "overdue" : "waiting");
      continue;
    }
    const key = pick.line.purchase_key;
    const consumption = { kwh: bill.kwh, m3: bill.m3 };
    const linkedEntry = links.get(key);
    if (linkedEntry == null) {
      const { expense_entry_id } = assignPurchaseToRealEstateExpense({
        purchaseKey: key,
        accountSlug: place.slug,
        kind,
        billMonth: utilityBillMonth(bill),
        kwh: consumption.kwh,
        m3: consumption.m3,
      });
      const monthsCovered = utilityBillMonthsCovered(bill);
      if (monthsCovered > 1) updateRealEstateExpenseMonthsCovered(expense_entry_id, monthsCovered);
      settle.run(expense_entry_id, bill.provider, bill.bill_number);
      claimedEntries.add(expense_entry_id);
      report("created", { expense_entry_id, purchase_key: key });
      // The created row links the charge: the next bill must see it.
      lines = loadGastosLinesForRealEstateMatching();
      links = linkOfKey();
      continue;
    }
    const entry = loadExpectationById(linkedEntry);
    const conflict = (message: string) => report("conflict", { expense_entry_id: linkedEntry, purchase_key: key, message });
    if (!entry) {
      conflict(`the charge is linked to bill row ${linkedEntry}, which is not a real-estate bill`);
      continue;
    }
    if (entry.expense_account_id !== place.id || entry.category !== kind) {
      conflict(`the charge is filed under ${entry.account_slug} / ${entry.category ?? "no kind"}, not ${place.slug} / ${kind}`);
      continue;
    }
    if (Math.round(entry.amount_clp) !== bill.amount) {
      conflict(`the bill row says ${Math.round(entry.amount_clp)} pesos, the bill ${bill.amount}`);
      continue;
    }
    const field = consumption.kwh != null ? "kwh" : consumption.m3 != null ? "m3" : null;
    if (field == null) {
      settle.run(linkedEntry, bill.provider, bill.bill_number);
      claimedEntries.add(linkedEntry);
      report("already_filed", { expense_entry_id: linkedEntry, purchase_key: key });
      continue;
    }
    const want = consumption[field]!;
    const have = entry[field];
    if (have != null && Math.abs(have - want) > 1e-9) {
      conflict(`the bill row has ${have} ${field}, the bill ${want}`);
      continue;
    }
    if (have == null) {
      updateRealEstateExpenseConsumption(linkedEntry, { kwh: entry.kwh, m3: entry.m3, [field]: want });
    }
    settle.run(linkedEntry, bill.provider, bill.bill_number);
    claimedEntries.add(linkedEntry);
    report(have == null ? "filled" : "already_filed", { expense_entry_id: linkedEntry, purchase_key: key });
  }
  details.unbilled_hoa_payments = unbilledHoaPayments(hoaPlaces, lines, new Set([...links.keys(), ...followedKeys]), todayYmd);
  return details;
}

/** Each place that receives gastos comunes statements → the issue day of its first one. */
function firstHoaStatementByPlace(places: ReadonlyMap<string, Place>): Map<number, { place: Place; since: string }> {
  const rows = db
    .prepare(`SELECT provider, service_account, MIN(issued_on) AS since FROM utility_bills WHERE service = 'hoa' GROUP BY provider, service_account`)
    .all() as { provider: string; service_account: string; since: string }[];
  const out = new Map<number, { place: Place; since: string }>();
  for (const r of rows) {
    const place = places.get(`${r.provider}|${normalizeCheckDigitId(r.service_account)}`);
    if (!place) continue;
    const prev = out.get(place.id);
    if (!prev || r.since < prev.since) out.set(place.id, { place, since: r.since });
  }
  return out;
}

/**
 * Gastos comunes payments of a place that receives statements, which no bill row holds (`taken`:
 * linked to a bill, or still a candidate of a waiting statement), dated from its first statement
 * through `UNBILLED_HOA_PAYMENT_GRACE_DAYS` ago: the statement for their month never arrived.
 */
export function unbilledHoaPayments(
  hoaPlaces: ReadonlyMap<number, { place: Place; since: string }>,
  lines: readonly FlowCcExpenseLineRow[],
  taken: ReadonlySet<string>,
  todayYmd: string
): UtilityBillApplyDetails["unbilled_hoa_payments"] {
  const until = chileCalendarAddDays(todayYmd, -UNBILLED_HOA_PAYMENT_GRACE_DAYS);
  const out: UtilityBillApplyDetails["unbilled_hoa_payments"] = [];
  for (const { place, since } of hoaPlaces.values()) {
    for (const l of lines) {
      if (taken.has(l.purchase_key) || lineDay(l) < since || lineDay(l) > until) continue;
      if (!linePaysKind(l, place.comunidad_patterns, "gastos_comunes")) continue;
      out.push({ place: place.slug, purchase_key: l.purchase_key, day: lineDay(l), amount: Math.round(linePesos(l)), merchant: l.merchant });
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.purchase_key.localeCompare(b.purchase_key));
}
