/**
 * A Tesorería payment is an owned property's contribuciones cuota when one reading of it fits: the
 * bill row is written from the payment and linked to it (`automatic` assign), so «Upcoming»
 * sees the cuota paid without the user assigning it. A run of the server task
 * `contribuciones_bills` (after the card feeds land: nightly, and hourly after a Santander or
 * Lider BCI listing).
 *
 * The payment: a whole payment (a «Total»-mode expense line, never a cuota line) whose merchant
 * names the Tesorería (`merchantNamesKind`), made this Chile month or the one before (history is
 * never back-filled), unlinked, never refused for a bill and never filed before
 * (`flow_contribuciones_marks` on its flow: a bill the user deletes stays deleted).
 *
 * The cuota it pays, per owned place (a place with a property account): the OLDEST unpaid cuota
 * whose due month the payment can pay — the payment's month or up to two months later
 * (`purchaseMonthMatchesBillSlot`, the bill window), so a late cuota paid in October or with the
 * next one is filed under its own month —, the place active then. The place: the one whose latest
 * earlier cuota the amount is within ±25 % of (`CONTRIBUCIONES_AUTO_BILL_BAND`; a semester's
 * readjustment is a few percent, and two properties' cuotas tell them apart). Payments are taken
 * in date order, each cuota once.
 *
 * Left for the user, as a notice: an amount above every fitting cuota's band (a reassessment, or
 * several cuotas at once), several places that fit. Only reported: a payment smaller than any
 * cuota (a fee paid to the Tesorería is no cuota), every cuota in reach already billed, no owned
 * place with a cuota on record.
 */
import { addCalendarMonths } from "nw-tracker-contracts";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { db } from "./db.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import {
  assignPurchasesToRealEstateExpenses,
  type ExpenseExpectationRow,
  billMonthFromSpentOn,
  linePesos,
  listRealEstateExpectations,
  loadAllRejections,
  loadGastosLinesForRealEstateMatching,
  loadLinkedPurchaseKeys,
  purchaseMonthForLine,
  purchaseMonthMatchesBillSlot,
} from "./realEstateExpenseMatching.js";
import { CONTRIBUCIONES_DUE_MONTHS, merchantNamesKind } from "./realEstateExpenseMerchants.js";

/** How far a payment may sit from the place's latest cuota and still be read as a cuota. */
export const CONTRIBUCIONES_AUTO_BILL_BAND = 0.25;

export type OwnedPlace = { id: number; slug: string; active_from: string | null; active_to: string | null };

type PlaceBill = Pick<ExpenseExpectationRow, "id" | "expense_account_id" | "spent_on" | "amount_clp">;

export type ContribucionesAutoBill = {
  purchase_key: string;
  merchant: string | null;
  purchase_on: string | null;
  amount_clp: number;
  /** The cuota's due month when filed (or the payment's month when not). */
  bill_month: string;
  place_id: number | null;
  place_slug: string | null;
  /** Null: filed (or, on a dry run, would be). Else why it was not. */
  skipped: string | null;
  /** A skip a person should look at, reported once (the payment's `noticed` mark), not just logged. */
  notice: boolean;
  /**
   * The payment is left for a person, whether or not it was reported before: while it stays a
   * candidate (unlinked, unrefused, in the window) the task keeps its keyed notice standing.
   */
  needs_person: boolean;
  /** The payment's flow (its keyed notice's subject); null for a line without one. */
  flow_id: number | null;
  expense_entry_id: number | null;
};

/** What the plan reads: the expense lines, the owned places, their contribuciones bills. */
export type ContribucionesAutoBillInputs = {
  todayYmd: string;
  lines: readonly FlowCcExpenseLineRow[];
  linkedKeys: ReadonlySet<string>;
  refusedKeys: ReadonlySet<string>;
  /** Payments the task filed before (a `filed` mark on their flow). */
  filedKeys: ReadonlySet<string>;
  places: readonly OwnedPlace[];
  bills: readonly PlaceBill[];
};

function activeIn(place: OwnedPlace, month: string): boolean {
  return (place.active_from == null || place.active_from <= month) && (place.active_to == null || place.active_to >= month);
}

function isDueMonth(month: string): boolean {
  return (CONTRIBUCIONES_DUE_MONTHS as readonly number[]).includes(Number(month.slice(5, 7)));
}

function pct(ratio: number): string {
  return `${Math.round((ratio - 1) * 100)} %`;
}

/** Which payments become which place's cuota, and why the others do not (pure). */
export function planContribucionesBills(input: ContribucionesAutoBillInputs): ContribucionesAutoBill[] {
  const earliestMonth = addCalendarMonths(monthKeyFromYmd(input.todayYmd), -1);
  const candidates = input.lines
    .filter(
      (ln) =>
        purchaseMonthForLine(ln) >= earliestMonth &&
        !input.linkedKeys.has(ln.purchase_key) &&
        !input.refusedKeys.has(ln.purchase_key) &&
        !input.filedKeys.has(ln.purchase_key) &&
        merchantNamesKind("contribuciones", ln.merchant_key)
    )
    .sort((a, b) => (purchaseMonthDay(a) < purchaseMonthDay(b) ? -1 : purchaseMonthDay(a) > purchaseMonthDay(b) ? 1 : a.purchase_key < b.purchase_key ? -1 : 1));

  /** Each place's cuotas on record (due months only), as this run files more. */
  const cuotas = new Map<number, { month: string; spent_on: string; id: number; amount: number }[]>();
  for (const b of input.bills) {
    const month = billMonthFromSpentOn(b.spent_on);
    if (!isDueMonth(month)) continue;
    cuotas.set(b.expense_account_id, [...(cuotas.get(b.expense_account_id) ?? []), { month, spent_on: b.spent_on, id: b.id, amount: b.amount_clp }]);
  }

  return candidates.map((ln) => {
    const purchaseMonth = purchaseMonthForLine(ln);
    const pesos = linePesos(ln);
    const out = (place: OwnedPlace | null, billMonth: string, skipped: string | null, notice = false): ContribucionesAutoBill => ({
      purchase_key: ln.purchase_key,
      merchant: ln.merchant ?? null,
      purchase_on: ln.purchase_on ?? null,
      amount_clp: pesos,
      bill_month: billMonth,
      place_id: place?.id ?? null,
      place_slug: place?.slug ?? null,
      skipped,
      notice,
      needs_person: notice,
      flow_id: ln.flow_id ?? null,
      expense_entry_id: null,
    });

    // Each place's reading: the oldest unpaid cuota in reach, and the latest cuota before it.
    type Reading = {
      place: OwnedPlace;
      target: string | null;
      base: { month: string; amount: number } | null;
      ratio: number | null;
      inReach: boolean;
    };
    const readings = input.places.flatMap((place): Reading[] => {
      const own = cuotas.get(place.id) ?? [];
      if (own.length === 0) return [];
      const dueMonths = [-2, -1, 0]
        .map((d) => addCalendarMonths(purchaseMonth, d))
        .filter((m) => isDueMonth(m) && purchaseMonthMatchesBillSlot(m, purchaseMonth) && activeIn(place, m));
      const target = dueMonths.find((m) => !own.some((c) => c.month === m));
      if (target == null) return [{ place, target: null, base: null, ratio: null, inReach: dueMonths.length > 0 }];
      const base = own
        .filter((c) => c.month < target)
        .sort((a, b) => (a.spent_on < b.spent_on ? 1 : a.spent_on > b.spent_on ? -1 : b.id - a.id))[0];
      if (!base) return [{ place, target, base: null, ratio: null, inReach: true }];
      return [{ place, target, base, ratio: pesos / base.amount, inReach: true }];
    });

    const fits = readings.filter((r) => r.ratio != null && Math.abs(r.ratio - 1) <= CONTRIBUCIONES_AUTO_BILL_BAND);
    if (fits.length === 1) {
      const fit = fits[0]!;
      cuotas.get(fit.place.id)!.push({ month: fit.target!, spent_on: `${fit.target}-31`, id: Number.MAX_SAFE_INTEGER, amount: pesos });
      return out(fit.place, fit.target!, null);
    }
    if (fits.length > 1) {
      return out(null, purchaseMonth, `fits the cuota of several places (${fits.map((f) => `${f.place.slug} ${f.target}`).join(", ")})`, true);
    }
    const priced = readings.filter((r) => r.ratio != null);
    if (priced.length > 0) {
      const larger = priced.filter((r) => r.ratio! > 1 + CONTRIBUCIONES_AUTO_BILL_BAND);
      if (larger.length > 0) {
        const r = larger[0]!;
        return out(
          r.place,
          r.target!,
          `${pesos} is ${pct(r.ratio!)} above ${r.place.slug}'s latest cuota (${r.base!.amount}, ${r.base!.month}): a reassessed cuota, or several cuotas at once? Assign it by hand`,
          true
        );
      }
      return out(null, purchaseMonth, `smaller than any cuota (${priced.map((r) => `${r.place.slug} ${r.base!.amount}`).join(", ")}): not a contribuciones payment`);
    }
    if (readings.some((r) => r.inReach && r.target == null)) {
      return out(null, purchaseMonth, "every cuota it could pay already has a bill");
    }
    if (readings.some((r) => r.target != null)) return out(null, purchaseMonth, "the place has no earlier cuota to compare the amount with", true);
    return out(null, purchaseMonth, "no owned place with a cuota on record has a cuota it could pay");
  });
}

function purchaseMonthDay(ln: FlowCcExpenseLineRow): string {
  return ln.purchase_on ?? `${purchaseMonthForLine(ln)}-01`;
}

function ownedPlaces(): OwnedPlace[] {
  return db
    .prepare(
      `SELECT a.id, a.slug, a.active_from, a.active_to FROM expense_accounts a
       JOIN expense_groups g ON g.id = a.group_id
       WHERE g.slug = 'real_estate' AND a.property_account_id IS NOT NULL ORDER BY a.id`
    )
    .all() as OwnedPlace[];
}

/** The payments' flows carrying a mark (`flow_contribuciones_marks`). */
function flowsMarked(mark: "filed" | "noticed"): Set<number> {
  return new Set(
    (db.prepare(`SELECT flow_id FROM flow_contribuciones_marks WHERE mark = ?`).all(mark) as { flow_id: number }[]).map((r) => r.flow_id)
  );
}

/** Plans from the database and writes the bills (nothing on a dry run). */
export function createContribucionesBillsFromPayments(opts: { todayYmd: string; dryRun: boolean }): ContribucionesAutoBill[] {
  const lines = loadGastosLinesForRealEstateMatching();
  const filedFlows = flowsMarked("filed");
  const results = planContribucionesBills({
    todayYmd: opts.todayYmd,
    lines,
    linkedKeys: loadLinkedPurchaseKeys(),
    refusedKeys: new Set([...loadAllRejections().values()].flatMap((keys) => [...keys])),
    filedKeys: new Set(lines.filter((l) => l.flow_id != null && filedFlows.has(l.flow_id)).map((l) => l.purchase_key)),
    places: ownedPlaces(),
    bills: listRealEstateExpectations().filter((e) => e.category === "contribuciones"),
  });
  const flowOf = new Map(lines.map((l) => [l.purchase_key, l.flow_id ?? null]));
  const requireFlow = (key: string): number => {
    const f = flowOf.get(key);
    if (f == null) throw new Error(`contribuciones: the payment ${key} has no flow to mark`);
    return f;
  };
  const mark = db.prepare(`INSERT OR IGNORE INTO flow_contribuciones_marks (flow_id, mark) VALUES (?, ?)`);
  // A payment left for a person is noticed once, then only logged.
  const noticed = flowsMarked("noticed");
  for (const r of results) if (r.notice && noticed.has(requireFlow(r.purchase_key))) r.notice = false;
  if (!opts.dryRun) for (const r of results) if (r.notice) mark.run(requireFlow(r.purchase_key), "noticed");
  const toWrite = results.filter((r) => r.skipped == null);
  if (!opts.dryRun && toWrite.length > 0) {
    db.transaction(() => {
      const written = assignPurchasesToRealEstateExpenses(
        toWrite.map((r) => ({ purchaseKey: r.purchase_key, accountSlug: r.place_slug!, kind: "contribuciones", billMonth: r.bill_month, automatic: true }))
      );
      written.forEach((w, i) => {
        const r = toWrite[i]!;
        r.expense_entry_id = w.expense_entry_id;
        mark.run(requireFlow(r.purchase_key), "filed");
      });
    })();
  }
  return results;
}
