/**
 * I7 (docs/invariants.md, docs/invariant-checks-plan.md §7c): the flows overview's «sin explicar»
 * (`cash_unexplained`, `flowsOverview.ts`) stays explained. Each month it is what checking moved that
 * no leg of the overview accounts for. Two frame costs no leg counts are known, and both are
 * computed from the movements and the app's own rates, never a story:
 * - the bank's spread on each conversion between two checking accounts: the value that entered
 *   less the value that left, dollars at the sell rate the app holds them at;
 * - the half spread on every dollar flow the legs count at the day's mid (`fx_daily`: a dollar
 *   checking account's single-leg rows, its card autopays — the income lines, the gastos lines and
 *   `loadCardPaymentsFromChecking` price them so) while the dollars are held at the sell rate:
 *   signed dollars × (sell − mid).
 * One more is no cost but a matter of months: a withdrawal a person linked to a credit of another month (`handReturnLinks.ts`)
 * leaves its month short by the pesos they share and the credit's month over by the same.
 * What those leave is the month's residual: rounding when the pipeline is right. The demo holds
 * every month to it (`demoData/invariants.ts`); the nightly integrity check holds the real months
 * from {@link UNEXPLAINED_FLOWS_START_MONTH} on, once each cartola of the month is on file.
 */
import { ymCompare } from "nw-tracker-contracts/formats/months";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listForeignCheckingAccountIds } from "./checkingCartolaLoaders.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { minorAmountSql } from "./moneySql.js";
import { buildFlowsOverviewPayload } from "./flowsOverview.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { matrixMonthForCartolaPeriodMonth } from "./importSyncDocumentMonth.js";
import { accountIdsUnderCheckingAccounts, cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { signedNativeDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import { storedPairRate } from "./rates.js";
import { convertValue } from "./valueConvert.js";

/** How far a month's residual may sit from zero, in pesos (the demo holds 3 pesos at most). */
export const UNEXPLAINED_FLOWS_TOLERANCE_CLP = 1_000;

/**
 * The first month the nightly check judges. Real history holds months the pipeline rebuilt (MACH
 * from its mails, early cartolas, months before the dollar account), whose residue is not known: the
 * user picked the month from `scripts/report-unexplained-flows.ts` run on a copy of the live
 * database (plan §7c, I7 «Baseline»). Report of 2026-12-16 (the day's 00:47 snapshot): every month
 * from 2026-04 through 2026-11 within the tolerance, 2026-03 the last one beyond it. Null would
 * check nothing.
 */
export const UNEXPLAINED_FLOWS_START_MONTH: string | null = "2026-04";

/** The known frame costs of each month, in pesos (positive = the residual they explain is positive). */
export function unexplainedKnownCostsByMonth(): Map<string, number> {
  const checking = new Set(accountIdsUnderCheckingAccounts());
  const cards = new Set(listCreditCardMasterAccountIds());
  const sell = (day: string) => {
    const r = convertValue(1, "usd", "clp", day, "asset");
    if (r == null) throw new Error(`unexplained flows: no USD sell rate on or before ${day}`);
    return r;
  };
  const mid = (day: string) => {
    const r = storedPairRate("usd", "clp", day);
    if (!r) throw new Error(`unexplained flows: no fx_daily row on or before ${day}`);
    return r.mid;
  };
  const inClp = (amount: number, currency: string, day: string) => {
    if (currency === "clp") return amount; // convention-ok: checking accounts hold pesos or dollars
    if (currency === "usd") return amount * sell(day); // convention-ok: checking accounts hold pesos or dollars
    throw new Error(`unexplained flows: a conversion between checking accounts in ${currency} on ${day}`);
  };
  const known = new Map<string, number>();
  const add = (month: string, clp: number) => known.set(month, (known.get(month) ?? 0) + clp);
  // The conversions between two checking accounts: what the receiving leg is worth less what left.
  const conversions = db
    .prepare(
      `SELECT from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on
         FROM movements WHERE from_account_id IS NOT NULL AND counter_currency IS NOT NULL`
    )
    .all() as {
    from_account_id: number;
    to_account_id: number;
    amount: number;
    currency: string;
    counter_amount: number;
    counter_currency: string;
    occurred_on: string;
  }[];
  for (const t of conversions) {
    if (!checking.has(t.from_account_id) || !checking.has(t.to_account_id)) continue;
    add(t.occurred_on.slice(0, 7), inClp(t.counter_amount, t.counter_currency, t.occurred_on) - inClp(t.amount, t.currency, t.occurred_on));
  }
  // The dollar flows the legs count at the mid, held at the sell rate.
  const rowsOf = db.prepare(
    `SELECT id, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on, note, units_delta, flow_kind
       FROM movements WHERE account_id = ? OR from_account_id = ?`
  );
  for (const id of listForeignCheckingAccountIds()) {
    for (const r of rowsOf.all(id, id) as MovementTransferRow[]) {
      // Its own rows, and its payments into a card master (a transfer elsewhere is a deposit leg).
      if (r.from_account_id != null && (r.to_account_id == null || !cards.has(r.to_account_id))) continue;
      add(r.occurred_on.slice(0, 7), signedNativeDeltaForAccountMovement(r, id, "usd") * (sell(r.occurred_on) - mid(r.occurred_on)));
    }
  }
  const dayOf = db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).pluck();
  for (const l of handReturnLinks()) {
    // Both ends in one month cancel.
    add((dayOf.get(l.withdrawal_movement_id) as string).slice(0, 7), -l.shared_clp);
    add((dayOf.get(l.credit_movement_id) as string).slice(0, 7), l.shared_clp);
  }
  return known;
}

export type UnexplainedFlowsMonth = {
  month: string;
  /** The overview's «sin explicar». */
  cash_unexplained: number;
  /** The fx result of the dollars held in checking, which the overview already counts. */
  cash_fx: number;
  /** {@link unexplainedKnownCostsByMonth}'s month. */
  known_costs: number;
  /** «sin explicar» less the known costs. */
  residual: number;
};

/** Every month of the overview, in pesos, oldest first. */
export function unexplainedFlowsByMonth(): UnexplainedFlowsMonth[] {
  const known = unexplainedKnownCostsByMonth();
  return buildFlowsOverviewPayload("clp", "total", null)
    .months.map((r) => {
      const knownCosts = known.get(r.period_month) ?? 0;
      return {
        month: r.period_month,
        cash_unexplained: r.cash_unexplained,
        cash_fx: r.cash_fx,
        known_costs: knownCosts,
        residual: r.cash_unexplained - knownCosts,
      };
    })
    .sort((a, b) => ymCompare(a.month, b.month));
}

/**
 * The months whose every cartola is on file: each cartola account (checking, cuenta vista) has a
 * cartola import for it (`checking_cartola_imports`, its `period_month`: the import-sync matrix's
 * `cartolaPeriodRangeCoversMonth`) from its first cartola on, as the import-sync
 * matrix expects them (an account's months before its first cartola, or an account with none, ask
 * for nothing). A month a cartola is still missing for is not judged: its movements may not all be in.
 */
export function monthsWithEveryCartola(months: readonly string[]): Set<string> {
  const accounts = [cartolaCashAccountIdOptional("cuenta_corriente"), cartolaCashAccountIdOptional("cuenta_vista")].filter(
    (id): id is number => id != null
  );
  const expected = accounts.map((id) => {
    const rows = db.prepare(`SELECT period_month, period_from, period_to FROM checking_cartola_imports WHERE account_id = ?`).all(id) as {
      period_month: string;
      period_from: string | null;
      period_to: string | null;
    }[];
    const onFile = new Set<string>();
    for (const row of rows) {
      const m = matrixMonthForCartolaPeriodMonth(row.period_month);
      if (m == null) throw new Error(`unexplained flows: account ${id} has a cartola import with period month «${row.period_month}»`);
      onFile.add(m);
    }
    const first = [...onFile].sort(ymCompare)[0] ?? null;
    return { covered: (m: string) => onFile.has(m), first };
  });
  return new Set(months.filter((m) => expected.every((e) => e.first == null || ymCompare(m, e.first) < 0 || e.covered(m))));
}

/**
 * The closed months from `startMonth` on, every cartola on file, whose residual is beyond the
 * tolerance; `checked` counts the months judged.
 */
export function unexplainedFlowsOff(
  startMonth: string,
  todayYmd: string = chileCalendarTodayYmd()
): { checked: number; off: UnexplainedFlowsMonth[] } {
  const currentMonth = todayYmd.slice(0, 7);
  const months = unexplainedFlowsByMonth().filter((m) => ymCompare(m.month, startMonth) >= 0 && ymCompare(m.month, currentMonth) < 0);
  const onFile = monthsWithEveryCartola(months.map((m) => m.month));
  const judged = months.filter((m) => onFile.has(m.month));
  return { checked: judged.length, off: judged.filter((m) => Math.abs(m.residual) > UNEXPLAINED_FLOWS_TOLERANCE_CLP) };
}
