import { InputError } from "./inputError.js";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { requestExpenseLinkSync } from "./expenseLinkSync.js";

import { accountHasRole, deptoPropertyIdOfAccount } from "./accountRoles.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { accountRowForId } from "./accountRowForMovement.js";
import type { MortgagePaymentCreateSchema, MortgagePaymentPreviewResponse } from "nw-tracker-contracts/dto";
import {
  deptoLedgerLoanCurrency,
  deptoLedgerPaymentCurrency,
  propertyLegFlowKind,
  deptoPaymentHumanNote,
  insertLoanPaymentRow,
  loanPaymentColumnsFromPaymentRow,
  mortgageFlowKindFromCuota,
  sheetRowToPaymentRow,
  type DeptoMortgageSheetRow,
} from "./deptoDividendosLedger.js";
import {
  computeMortgagePaymentRow,
  defaultIncendioClpFromLedger,
  suggestNextMortgageCuota,
  type MortgagePaymentInput,
} from "./mortgagePaymentCompute.js";
import { prepaymentMissingBefore } from "./loanCapitalPayments.js";
import { mortgageLedgerRowDto } from "./mortgageLedgerDto.js";
import { loanPaymentType, loanTerms } from "./loanTerms.js";
import { markBalanceDerived, markBalanceStatedBy } from "./loanPaymentBalanceSource.js";
import { syncLoanPaymentFlowParts } from "./flows/loanPaymentParts.js";
import { mortgagePaymentBodySchema } from "nw-tracker-contracts/requests/mortgage";
import { parseRequestBody } from "nw-tracker-contracts/requests/issues";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

export type { MortgagePaymentCreateSchema, MortgagePaymentPreviewResponse };

export function mortgagePaymentCreateSchemaForAccount(
  accountId: number
): MortgagePaymentCreateSchema | null {
  if (!Number.isFinite(accountId) || accountId <= 0) return null;
  const account = accountRowForId(accountId);
  if (!account) return null;
  if (accountBucketKindSlug(account.bucket_slug) !== "mortgage") return null;
  if (!accountHasRole(accountId, "loan_of")) return null;
  const ledger = deptoLedgerForLoan(accountId);
  if (ledger.length === 0) return null;
  const terms = loanTerms(accountId);
  const { life_insurance_factor, payment_type } = terms;
  return {
    next_cuota: suggestNextMortgageCuota(ledger, terms),
    loan_currency: deptoLedgerLoanCurrency(ledger),
    payment_currency: deptoLedgerPaymentCurrency(ledger),
    default_incendio_pay: defaultIncendioClpFromLedger(ledger),
    ...(life_insurance_factor == null ? { desgravamen_required: true } : {}),
    ...(payment_type === "fixed" ? { fixed_payment: true } : {}),
    ...(payment_type == null ? { payment_type_required: true } : {}),
  };
}

export function requireDeptoMortgageAccount(accountId: number): void {
  const account = accountRowForId(accountId);
  if (!account) throw new InputError("Account not found");
  if (accountBucketKindSlug(account.bucket_slug) !== "mortgage") {
    throw new InputError("Mortgage payments can only be logged on the depto mortgage account");
  }
  if (!accountHasRole(accountId, "loan_of")) {
    throw new InputError("Mortgage payment entry is only enabled for a loan of a property (loan_of role)");
  }
}

function deptoPaymentExists(loanAccountId: number, cuota: string, occurredOn: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS o FROM loan_payments p JOIN movements m ON m.id = p.movement_id
       WHERE p.loan_account_id = ? AND p.cuota = ? AND m.occurred_on = ? LIMIT 1`
    )
    .get(loanAccountId, cuota, occurredOn) as { o: number } | undefined;
  return row != null;
}

/** A peso figure `computeMortgagePaymentRow` always computes (the row type allows null for stored rows of other kinds). */
function requireComputed(value: number | null, field: string): number {
  if (value == null) throw new Error(`mortgage payment: the computed row has no ${field}`);
  return value;
}

/**
 * A cuota typed by hand, as its loan's payment type reads it. Variable: the principal is split off the
 * minimum. Fixed: all that is no interest or insurance is principal, so a minimum, a maximum or an
 * extra is refused. With no type stated nothing says which: refused.
 */
function typedPaymentInput(loanAccountId: number, input: MortgagePaymentInput): MortgagePaymentInput {
  const type = loanPaymentType(loanAccountId);
  if (type == null) throw new InputError("the loan's payment type is needed first: state it in its data");
  if (type === "variable") return input;
  if (input.min_uf != null || input.max_uf != null || input.amortizacion_ext_clp != null) {
    throw new InputError("a loan with a fixed payment has no minimum, maximum or extra capital");
  }
  return { ...input, amortizacion_ext_clp: 0 };
}

/** The form's preview, in the payload's role-named keys (`mortgageLedgerDto.ts`). */
export function previewMortgagePayment(
  accountId: number,
  rawInput: MortgagePaymentInput
): MortgagePaymentPreviewResponse {
  requireDeptoMortgageAccount(accountId);
  const ledger = deptoLedgerForLoan(accountId);
  const computed = computeMortgagePaymentRow(ledger, typedPaymentInput(accountId, rawInput), loanTerms(accountId));
  const { input } = computed;
  return {
    sheet: mortgageLedgerRowDto(computed.sheet),
    input: {
      occurred_on: input.occurred_on,
      pago_pay: input.pago_clp,
      interes_pay: input.interes_clp,
      incendio_pay: input.incendio_clp,
      ...(input.desgravamen_clp !== undefined ? { desgravamen_pay: input.desgravamen_clp } : {}),
      ...(input.cuota !== undefined ? { cuota: input.cuota } : {}),
      ...(input.min_uf !== undefined ? { min_loan: input.min_uf } : {}),
      ...(input.max_uf !== undefined ? { max_loan: input.max_uf } : {}),
      ...(input.amortizacion_ext_clp !== undefined ? { amortizacion_ext_pay: input.amortizacion_ext_clp } : {}),
      ...(input.credito_restante_uf !== undefined ? { credito_restante_loan: input.credito_restante_uf } : {}),
    },
    loan_currency: computed.sheet.loan_currency,
    payment_currency: computed.sheet.payment_currency,
    desgravamen_default_pay: computed.desgravamen_default_clp,
    desgravamen_used_override: computed.desgravamen_used_override,
    credito_restante_derived_loan: computed.credito_restante_derived_uf,
    credito_restante_used_override: computed.credito_restante_used_override,
    property_net_pay: requireComputed(computed.sheet.valor_neto_clp, "valor_neto_clp"),
    mortgage_balance_pay: requireComputed(computed.sheet.restante_clp, "restante_clp"),
  };
}

export type CommitMortgagePaymentResult = {
  sheet_row: DeptoMortgageSheetRow;
  mortgage_movement_id: number;
  property_movement_id: number;
};

/**
 * Writes the cuota's two movements (mortgage + property) and their `loan_payments` rows. The
 * property's appraisal is not written: the ledger carries the latest one forward.
 * `origin` names the writer — `manual` for the form, `import` for the lender's portal (`mortgage.lender_statement`) — and the
 * human note follows it, as who stated the balance after does. `balanceDerived` says nobody did; unset,
 * it is derived when the input gives none.
 */
export function commitMortgagePayment(
  accountId: number,
  rawInput: MortgagePaymentInput,
  opts: { origin: "manual" | "import"; balanceDerived?: boolean } = { origin: "manual" }
): CommitMortgagePaymentResult {
  const manual = opts.origin === "manual";
  requireDeptoMortgageAccount(accountId);
  // The loan the payment is logged on, and the property its `loan_of` names.
  const mortgageId = accountId;
  const propertyId = deptoPropertyIdOfAccount(mortgageId);
  if (propertyId == null) throw new Error(`Mortgage account ${mortgageId} is the loan of no property`);

  const ledger = deptoLedgerForLoan(mortgageId);
  const computed = computeMortgagePaymentRow(ledger, manual ? typedPaymentInput(accountId, rawInput) : rawInput, loanTerms(accountId));
  const { sheet } = computed;
  const cuota = sheet.cuota;
  const occurred_on = sheet.occurred_on;

  if (deptoPaymentExists(mortgageId, cuota, occurred_on)) {
    throw new InputError(`Depto payment already exists for cuota ${cuota} on ${occurred_on}`);
  }
  if (ledger.some((r) => r.cuota === cuota && r.occurred_on === occurred_on)) {
    throw new InputError(`Movement ledger already has cuota ${cuota} on ${occurred_on}`);
  }

  // Whoever states the balance it started from has placed the prepayments before it.
  const missing = rawInput.balance_before_uf != null ? null : prepaymentMissingBefore(mortgageId, occurred_on);
  if (missing) throw new InputError(missing);

  const paymentRow = sheetRowToPaymentRow(sheet);
  const paymentCols = loanPaymentColumnsFromPaymentRow(paymentRow, sheet.loan_currency, sheet.payment_currency);
  const mortgageFlowKind = mortgageFlowKindFromCuota(cuota);

  const tx = db.transaction(() => {
    const mortgageMovementId = insertMovement({
      accountId: mortgageId,
      amount: Math.abs(sheet.pago_clp),
      currency: sheet.payment_currency,
      occurredOn: occurred_on,
      note: deptoPaymentHumanNote("loan", cuota, manual),
      flowKind: mortgageFlowKind,
      evidence: APP_EVIDENCE,
    });
    const propertyMovementId = insertMovement({
      accountId: propertyId,
      amount: sheet.pago_clp,
      currency: sheet.payment_currency,
      occurredOn: occurred_on,
      note: deptoPaymentHumanNote("property", cuota, manual),
      ...(propertyLegFlowKind(sheet.payment_currency) ? { flowKind: propertyLegFlowKind(sheet.payment_currency) } : {}),
      evidence: APP_EVIDENCE,
    });
    insertLoanPaymentRow({
      movement_id: mortgageMovementId,
      loan_account_id: mortgageId,
      leg: "loan",
      origin: opts.origin,
      ...paymentCols,
    });
    insertLoanPaymentRow({
      movement_id: propertyMovementId,
      loan_account_id: mortgageId,
      leg: "property",
      origin: opts.origin,
      ...paymentCols,
    });
    const legs = [mortgageMovementId, propertyMovementId];
    if (opts.balanceDerived ?? !computed.credito_restante_used_override) markBalanceDerived(legs);
    else markBalanceStatedBy(legs, manual ? "person" : "lender");
    if (rawInput.unexplained_clp) {
      db.prepare(`UPDATE loan_payments SET parts_difference_reason = ? WHERE movement_id IN (?, ?)`).run(
        "the lender's own row is short of its total",
        mortgageMovementId,
        propertyMovementId
      );
    }
    // The new cuota's parts on its property-leg flow (the compute makes them add up to the payment, or the reason above says why not).
    syncLoanPaymentFlowParts([]);
    // The bank line that paid this cuota pairs with it now, not at the next import. Inside the
    // transaction: a pairing that throws (two lines fit the cuota) must leave no half-saved payment.
    requestExpenseLinkSync();
    return {
      sheet_row: sheet,
      mortgage_movement_id: mortgageMovementId,
      property_movement_id: propertyMovementId,
    };
  });

  return tx();
}

/**
 * The form's body (`MortgagePaymentInputDto`: role-named keys, read by the contracts'
 * `mortgagePaymentBodySchema`) as the compute's input; a body it refuses is an `InputError`.
 */
export function parseMortgagePaymentBody(raw: unknown): MortgagePaymentInput {
  const parsed = parseRequestBody(mortgagePaymentBodySchema, raw);
  if (!parsed.ok) throw new InputError(parsed.error);
  const body = parsed.data;
  return {
    occurred_on: body.occurred_on,
    pago_clp: body.pago_pay,
    interes_clp: body.interes_pay,
    incendio_clp: body.incendio_pay,
    desgravamen_clp: body.desgravamen_pay ?? null,
    cuota: body.cuota ?? null,
    min_uf: body.min_loan ?? null,
    max_uf: body.max_loan ?? null,
    amortizacion_ext_clp: body.amortizacion_ext_pay ?? null,
    credito_restante_uf: body.credito_restante_loan ?? null,
  };
}
