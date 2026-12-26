/**
 * Withdrawals a person said were taken in cash (`flow_cash_withdrawals`). Cash loses its trail: the deposit made by hand into
 * another account may be smaller (part was spent), larger (other cash was added), or never made. The person may link one
 * deposit of any amount (`handReturnLinks.ts`), and each peso keeps one meaning:
 *  - what both movements share moved between the two accounts: no income, no expense;
 *  - what the withdrawal has beyond it was spent: an expense line of the withdrawal, dated its day, for a person to classify;
 *  - what the deposit has beyond it is a cash deposit of its own: income, as any other, for a person to classify.
 * No movement is rewritten, so both balances stay as the banks state them and undoing it restores everything.
 */
import { movementDescription } from "./bankRowFacts.js";
import { normalizeCcExpenseMerchantKey, UNCLASSIFIED_CC_EXPENSE_SLUG, loadCcExpenseCategoryMaps } from "./ccExpenseCategories.js";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { checkingMovementPurchaseKey } from "./expenseKeys.js";
import { db } from "./db.js";
import { expenseGastosAmountUsdAtDate } from "./flowMoneyAtDate.js";
import type { FlowCcExpenseLineRowDraft } from "./expenseLineTypes.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { MOVEMENT_CLP_LEG_SQL } from "./movementAmounts.js";

export type CashWithdrawal = { movement_id: number; account_id: number; occurred_on: string; /** Positive: what no deposit is linked to. */ spent_clp: number };

export function listCashWithdrawals(): CashWithdrawal[] {
  const shared = new Map<number, number>();
  for (const l of handReturnLinks()) shared.set(l.withdrawal_movement_id, (shared.get(l.withdrawal_movement_id) ?? 0) + l.shared_clp);
  const rows = db
    .prepare(
      `SELECT m.id AS movement_id, m.account_id, m.occurred_on, ${MOVEMENT_CLP_LEG_SQL} AS amount_clp
       FROM flow_cash_withdrawals c JOIN movements m ON m.flow_id = c.flow_id ORDER BY m.occurred_on, m.id`
    )
    .all() as { movement_id: number; account_id: number; occurred_on: string; amount_clp: number }[];
  return rows.map(({ amount_clp, ...r }) => {
    const spent_clp = Math.round(Math.abs(amount_clp)) - (shared.get(r.movement_id) ?? 0);
    if (spent_clp < 0) throw new Error(`cash withdrawal ${r.movement_id} is linked to more pesos than it has`);
    return { ...r, spent_clp };
  });
}

/** The cash that was spent, one line per withdrawal, each filed by itself: a withdrawal has no vendor for a rule. */
export function cashWithdrawalExpenseLines(): FlowCcExpenseLineRowDraft[] {
  const spent = listCashWithdrawals().filter((w) => w.spent_clp > 0);
  const { uniquePurchases } = loadCcExpenseCategoryMaps([...new Set(spent.map((w) => w.account_id))]);
  return spent.map((w) => {
    const month = monthKeyFromYmd(w.occurred_on);
    if (!month) throw new Error(`cash withdrawal ${w.movement_id}: no month for ${w.occurred_on}`);
    const description = movementDescription(w.movement_id);
    return {
      source: "checking",
      statement_line_id: w.movement_id,
      account_id: w.account_id,
      expense_month: month,
      billing_month: month,
      purchase_month: month,
      line_role: "purchase",
      occurred_on: w.occurred_on,
      purchase_on: w.occurred_on,
      statement_date: "",
      amount_clp: w.spent_clp,
      amount_usd: null,
      amount_usd_at_expense: expenseGastosAmountUsdAtDate(w.spent_clp, null, w.occurred_on),
      merchant: description || null,
      installment_flag: 0,
      nro_cuota_current: null,
      nro_cuota_total: null,
      merchant_key: normalizeCcExpenseMerchantKey(description),
      category_slug: uniquePurchases.get(`${w.account_id}|${checkingMovementPurchaseKey(w.movement_id, "gastos")}`) ?? UNCLASSIFIED_CC_EXPENSE_SLUG,
      category_unique: true,
      origin_card_last4: null,
      primary_card_last4: null,
    };
  });
}
