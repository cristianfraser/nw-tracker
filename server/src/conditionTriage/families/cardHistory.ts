/**
 * `card-history:<account>:<month>[:<currency>]` (docs/card-triage-plan.md §3): a closed facturación
 * whose printed cuotas are not its plans' cuotas (`ccBilledCuotasIdentity`, the ledger integrity
 * check's card section). Tier `rules`: planting a closed facturación means the statement import on a
 * synthetic card, so no reproduction yet; the coded rules name the rows.
 *
 * - The slice: the month's identity row in the stream (billed, cuota a pagar, nota-cancelled,
 *   residual), the printed cuota lines of the month's statements in that currency with the plan each
 *   is paid against (`cc_installment_payments` by the line's parser row), and the month's plan
 *   payments that stand on no printed line of the month.
 * - `line_without_plan`: the residual is positive and exactly one printed cuota line that no plan is
 *   paid against equals it — the plan ledger lacks the plan (or holds one plan for two purchases).
 * - `plan_not_billed`: the residual is negative and exactly one plan payment of the month that stands
 *   on no printed line equals its opposite — the ledger bills a cuota the statement does not.
 * Both are verdicts only (`unknown`, the rows as evidence): the plan ledger is rebuilt from the
 * statements, so the fix is the merge's, never a row written from here.
 */
import { ccBilledCuotasIdentity, type CcBilledCuotasMonth } from "../../ccBilledCuotasIdentity.js";
import { isStatementSourceKind } from "../../ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "../../ccStatementsDb.js";
import { db } from "../../db.js";
import { currencyMinorDigits, fromMinorIn } from "../../displayUnits.js";
import { cardBillingCurrency } from "../../cards/cardCurrencies.js";
import { findLines, planRows } from "../../cards/purchases.js";
import type { FindingDraft, RulesFinding } from "../investigate/explain.js";
import type { TriageFamilyModule } from "./types.js";

const PREFIX = "card-history:";

type PrintedCuota = { line_id: number; parser_row_id: string | null; cuota: number; cuota_current: number | null; cuota_total: number | null; plan_id: number | null };
type UnprintedPayment = { payment_id: number; plan_id: number; amount: number; cuota_current: number | null; cuota_total: number | null };

export type CardHistorySlice = {
  key: string;
  account: number;
  billing_month: string;
  currency: string;
  identity: CcBilledCuotasMonth | null;
  printed: PrintedCuota[];
  unprinted_payments: UnprintedPayment[];
};

function parseKey(key: string): { account: number; month: string; currency: string | null } {
  const [, accountText, month, currency] = key.split(":");
  const account = Number(accountText);
  if (!key.startsWith(PREFIX) || !Number.isInteger(account) || account <= 0 || !month || !/^\d{4}-\d{2}$/.test(month)) {
    throw new Error(`slice: ${key} is not a card-history key`);
  }
  return { account, month, currency: currency ?? null };
}

function cardHistorySlice(key: string): CardHistorySlice {
  const { account, month, currency: keyCurrency } = parseKey(key);
  const frame = cardBillingCurrency(account);
  const currency = keyCurrency ?? frame;
  const identity =
    ccBilledCuotasIdentity(account).find((r) => r.billing_month === month && (r.currency ?? frame) === currency) ?? null;
  const statementIds = new Set(
    listCcStatementsForAccount(account)
      .filter((s) => s.billing_month === month && s.currency === currency && isStatementSourceKind(s.source_kind))
      .map((s) => s.id)
  );
  const planByRow = new Map<string, number>();
  const planIds = planRows([account]).map((p) => p.id);
  const payments =
    planIds.length === 0
      ? []
      : (db
          .prepare(
            `SELECT id, purchase_id, amount_minor, cuota_current, cuota_total, parser_row_id FROM cc_installment_payments
             WHERE purchase_id IN (${planIds.map(() => "?").join(", ")}) AND currency = ? AND statement_period_month = ?`
          )
          .all(...planIds, currency, month) as { id: number; purchase_id: number; amount_minor: number; cuota_current: number | null; cuota_total: number | null; parser_row_id: string | null }[]);
  for (const p of payments) if (p.parser_row_id != null) planByRow.set(p.parser_row_id, p.purchase_id);
  const printed: PrintedCuota[] = findLines({ accountId: account, currency, installmentFlag: 1 })
    .filter((l) => statementIds.has(l.statement_id) && l.nro_cuota_current != null && l.nro_cuota_current >= 1)
    .map((l) => ({
      line_id: l.line_id,
      parser_row_id: l.parser_row_id,
      cuota: l.cuota_amount ?? 0,
      cuota_current: l.nro_cuota_current,
      cuota_total: l.nro_cuota_total,
      plan_id: l.parser_row_id == null ? null : (planByRow.get(l.parser_row_id) ?? null),
    }));
  const printedRows = new Set(printed.map((l) => l.parser_row_id).filter((r): r is string => r != null));
  const unprinted_payments = payments
    .filter((p) => p.parser_row_id == null || !printedRows.has(p.parser_row_id))
    .map((p) => ({ payment_id: p.id, plan_id: p.purchase_id, amount: fromMinorIn(p.amount_minor, currency), cuota_current: p.cuota_current, cuota_total: p.cuota_total }));
  return { key, account, billing_month: month, currency, identity, printed, unprinted_payments };
}

function sameCoin(a: number, b: number, currency: string): boolean {
  return Math.abs(a - b) < 10 ** -currencyMinorDigits(currency) / 2;
}

function draft(summary: string, evidence: FindingDraft["evidence"]): RulesFinding {
  return {
    draft: {
      verdict: "unknown",
      confidence: "medium",
      summary: summary.slice(0, 800),
      evidence: evidence.slice(0, 20),
      options: [],
      questions: [],
      missing_evidence: null,
      expect_by: null,
      disclosure: "none",
      reproduced: null,
      reproduction: null,
      model: "rules",
    },
    answers_seen: [],
  };
}

function cardHistoryRules(slice: CardHistorySlice): RulesFinding | null {
  const residual = slice.identity?.unexplained ?? 0;
  if (slice.identity == null || sameCoin(residual, 0, slice.currency)) return null;
  const amount = `${residual} ${slice.currency}`;
  if (residual > 0) {
    const fits = slice.printed.filter((l) => l.plan_id == null && sameCoin(l.cuota, residual, slice.currency));
    const line = fits[0];
    if (fits.length !== 1 || line == null) return null;
    return draft(
      `The ${slice.billing_month} statement prints a cuota ${line.cuota_current ?? "?"}/${line.cuota_total ?? "?"} of ${amount} that no plan is paid against, and the facturación bills exactly that much more than its plans: the plan ledger lacks this purchase's plan (or holds one plan for two identical purchases).`,
      [
        { kind: "row", ref: `cc_statement_lines:${line.line_id}`, note: "The printed cuota no plan is paid against." },
        { kind: "row", ref: `card-history:${slice.account}:${slice.billing_month}`, note: `billed ${slice.identity.billed}, plans' cuota a pagar ${slice.identity.cuota_a_pagar}, nota-cancelled ${slice.identity.cancelled}` },
      ]
    );
  }
  const fits = slice.unprinted_payments.filter((p) => sameCoin(p.amount, -residual, slice.currency));
  const payment = fits[0];
  if (fits.length !== 1 || payment == null) return null;
  return draft(
    `Plan ${payment.plan_id} bills a cuota ${payment.cuota_current ?? "?"}/${payment.cuota_total ?? "?"} of ${-residual} ${slice.currency} in ${slice.billing_month} that no printed line of the month stands for, and the plans bill exactly that much more than the statement: the plan's schedule is a month off, or the plan is a copy of another.`,
    [
      { kind: "row", ref: `cc_installment_payments:${payment.payment_id}`, note: "The plan's cuota with no printed line." },
      { kind: "row", ref: `cc_installment_purchases:${payment.plan_id}`, note: "Its plan." },
    ]
  );
}

export const cardHistoryFamily = {
  cutSlice: (key: string) => cardHistorySlice(key),
  explain: (slice: CardHistorySlice) => cardHistoryRules(slice),
  missingEvidence:
    "Deciding it needs the statement's plan section beside the plan ledger: which purchase the residual is, when no single printed cuota or plan cuota equals it.",
} satisfies TriageFamilyModule<CardHistorySlice>;
