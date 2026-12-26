import { isWholeCoin } from "nw-tracker-contracts/formats/money";
import { InputError } from "./inputError.js";
import {
  deptoLedgerLoanCurrency,
  deptoLedgerPaymentCurrency,
  loanToPaymentRate,
  roundToPaymentCoin,
  sumPresent,
  type DeptoMortgageSheetRow,
  deptoLedgerChronoCompare,
} from "./deptoDividendosLedger.js";
import { currencyMinorDigits } from "./displayUnits.js";
import {
  computeMortgagePaymentAnalytics,
  mortgageAnalyticsMetaFromLedger,
  roundUf4,
} from "./mortgagePaymentAnalytics.js";
import { firstPaidCuota, numericCuota, owedAfterRows } from "./loanSchedule.js";
import type { LoanTerms } from "./loanTerms.js";
import { requireAt } from "./requireAt.js";
import type { MortgagePaymentInput } from "./mortgagePaymentTypes.js";

export type { MortgagePaymentInput } from "./mortgagePaymentTypes.js";

const PAYMENT_RECONCILE_TOLERANCE_CLP = 1;

/**
 * Max distance between the derived «crédito restante» and a bank-stated one. Rounding
 * noise from 4-decimal CLP→UF conversion is ±0,0002 UF; anything larger is a typo or a
 * misread statement and must fail fast, not silently rewrite the balance.
 */
const CREDITO_RESTANTE_OVERRIDE_TOLERANCE_UF = 0.005;

export type MortgagePaymentComputeResult = {
  sheet: DeptoMortgageSheetRow;
  input: MortgagePaymentInput;
  /** Null while nobody stated the loan's insurance factor. */
  desgravamen_default_clp: number | null;
  desgravamen_used_override: boolean;
  credito_restante_derived_uf: number;
  credito_restante_used_override: boolean;
};

/**
 * A figure typed in the loan's currency (a minimum or maximum payment, a stated balance) is a whole
 * coin of it, as `loan_payments` stores it (migration 439): more decimals is a typo, refused here.
 */
export function requireLoanCoins(figures: Readonly<Record<string, number | null>>, loanCurrency: string): void {
  const digits = currencyMinorDigits(loanCurrency);
  for (const [field, v] of Object.entries(figures)) {
    if (v != null && !isWholeCoin(v, digits)) {
      throw new InputError(`${field} must have at most ${digits} decimals (${v})`);
    }
  }
}

function roundUf5(v: number): number {
  return Math.round(v * 1e5) / 1e5;
}

function clpToUfPago(clp: number, ufClpDay: number): number {
  return roundUf5(clp / ufClpDay);
}

function clpToUf(clp: number, ufClpDay: number): number {
  return roundUf4(clp / ufClpDay);
}

function splitAmortFromMinPayment(
  pago_clp: number,
  interes_clp: number,
  incendio_clp: number,
  desgravamen_clp: number,
  min_uf: number,
  total_seguros_uf: number,
  uf_clp_day: number,
  roundPay: (v: number) => number
): { amortizacion_clp: number; amortizacion_ext_clp: number } {
  const interesUf = roundUf4(interes_clp / uf_clp_day);
  const scheduledAmortUf = roundUf4(min_uf - total_seguros_uf - interesUf);
  if (scheduledAmortUf < 0) {
    throw new InputError(
      `Negative scheduled amortización UF from min payment: min ${min_uf} − seguros ${total_seguros_uf} − interés ${interesUf}`
    );
  }
  const amortizacion_clp = roundPay(scheduledAmortUf * uf_clp_day);
  const amortizacion_ext_clp = roundPay(pago_clp - interes_clp - incendio_clp - desgravamen_clp - amortizacion_clp);
  if (amortizacion_ext_clp < 0) {
    throw new InputError(
      `Payment too small for scheduled cuota: prepago would be ${amortizacion_ext_clp} CLP after amort ${amortizacion_clp}`
    );
  }
  return { amortizacion_clp, amortizacion_ext_clp };
}

function requireYmd(occurredOn: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn.trim())) {
    throw new InputError(`Invalid occurred_on: ${occurredOn} (expected YYYY-MM-DD)`);
  }
}

/** The cuota after the ledger's last one; before any, the first the loan pays, 1 while nobody stated another. */
export function suggestNextMortgageCuota(ledger: readonly DeptoMortgageSheetRow[], terms: Pick<LoanTerms, "grace_cuotas" | "first_cuota_number">): string {
  let max = 0;
  for (const row of ledger) {
    const n = numericCuota(row.cuota);
    if (n != null && n > max) max = n;
  }
  return String(max === 0 ? (firstPaidCuota(terms) ?? 1) : max + 1);
}

export function defaultIncendioClpFromLedger(ledger: readonly DeptoMortgageSheetRow[]): number | null {
  for (let i = ledger.length - 1; i >= 0; i--) {
    const v = ledger[i]!.incendio_clp;
    if (v != null && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

/** A cuota's life insurance: what is owed before it, in the payments' currency, × the loan's own factor. */
export function defaultDesgravamenClp(balanceBeforeUf: number, ufClpDay: number, factor: number): number {
  if (!Number.isFinite(balanceBeforeUf) || balanceBeforeUf <= 0) {
    throw new Error("Cannot compute desgravamen: invalid balance-before UF");
  }
  if (!Number.isFinite(ufClpDay) || ufClpDay <= 0) {
    throw new Error("Cannot compute desgravamen: invalid UF día");
  }
  return balanceBeforeUf * ufClpDay * factor;
}

function priorMortgagePaymentRow(
  ledger: readonly DeptoMortgageSheetRow[],
  occurredOn: string,
  cuota: string
): DeptoMortgageSheetRow | null {
  const sorted = [...ledger].sort((a, b) => sortSheetRows(a, b));
  let prior: DeptoMortgageSheetRow | null = null;
  for (const row of sorted) {
    if (row.cuota === cuota && row.occurred_on === occurredOn) {
      throw new InputError(`Mortgage payment already exists for cuota ${cuota} on ${occurredOn}`);
    }
    if (
      row.occurred_on < occurredOn ||
      (row.occurred_on === occurredOn && row.cuota.localeCompare(cuota) < 0)
    ) {
      prior = row;
    } else {
      break;
    }
  }
  return prior;
}

function sortSheetRows(a: DeptoMortgageSheetRow, b: DeptoMortgageSheetRow): number {
  const c = a.occurred_on.localeCompare(b.occurred_on);
  return c !== 0 ? c : a.cuota.localeCompare(b.cuota);
}

export function computeMortgagePaymentRow(
  ledger: readonly DeptoMortgageSheetRow[],
  rawInput: MortgagePaymentInput,
  terms: Pick<LoanTerms, "annual_rate" | "life_insurance_factor" | "grace_cuotas" | "first_cuota_number" | "charged_outside_balance" | "outside_balance_owed">
): MortgagePaymentComputeResult {
  requireYmd(rawInput.occurred_on);
  const occurred_on = rawInput.occurred_on.trim();

  const pago_clp = rawInput.pago_clp;
  const interes_clp = rawInput.interes_clp;
  const incendio_clp = rawInput.incendio_clp;
  const explicitAmortExt =
    rawInput.amortizacion_ext_clp != null && Number.isFinite(rawInput.amortizacion_ext_clp);

  if (!Number.isFinite(pago_clp) || pago_clp <= 0) {
    throw new InputError("pago_clp must be a positive number");
  }
  if (!Number.isFinite(interes_clp) || interes_clp < 0) {
    throw new InputError("interes_clp must be a non-negative number");
  }
  if (!Number.isFinite(incendio_clp) || incendio_clp < 0) {
    throw new InputError("incendio_clp must be a non-negative number");
  }
  if (explicitAmortExt && rawInput.amortizacion_ext_clp! < 0) {
    throw new InputError("amortizacion_ext_clp must be a non-negative number");
  }

  const unexplained_clp = rawInput.unexplained_clp ?? 0;
  if (unexplained_clp !== 0 && !explicitAmortExt) {
    throw new Error("a cuota whose row leaves pesos unexplained must state its extra principal: they would be taken for it");
  }

  const cuota = (rawInput.cuota?.trim() || suggestNextMortgageCuota(ledger, terms)).trim();
  if (!cuota) throw new InputError("cuota is required");

  const prior = priorMortgagePaymentRow(ledger, occurred_on, cuota);
  const balanceBeforeUf = rawInput.balance_before_uf ?? prior?.credito_restante_uf;
  if (balanceBeforeUf == null || !Number.isFinite(balanceBeforeUf)) {
    throw new InputError(
      "Cannot compute payment: no prior crédito restante UF in ledger (log payments in order)"
    );
  }

  const loanCurrency = deptoLedgerLoanCurrency(ledger);
  const paymentCurrency = deptoLedgerPaymentCurrency(ledger);
  const roundPay = (v: number): number => roundToPaymentCoin(v, paymentCurrency);
  // Units of the payment currency per unit of the loan's, that day (the `_clp` figures are in the former).
  const uf_clp_day = loanToPaymentRate(loanCurrency, paymentCurrency, occurred_on);
  if (uf_clp_day == null || !Number.isFinite(uf_clp_day) || !(uf_clp_day > 0)) {
    throw new Error(`No ${loanCurrency} rate on file on or before ${occurred_on}`);
  }

  const desgravamen_default_clp =
    terms.life_insurance_factor == null ? null : roundPay(defaultDesgravamenClp(balanceBeforeUf, uf_clp_day, terms.life_insurance_factor));
  const desgravamen_used_override =
    rawInput.desgravamen_clp != null && Number.isFinite(rawInput.desgravamen_clp);
  const desgravamen_clp = desgravamen_used_override
    ? roundPay(rawInput.desgravamen_clp!)
    : desgravamen_default_clp;
  if (desgravamen_clp == null) {
    throw new InputError("the life insurance is needed: type it, or state the loan's life insurance factor in its data");
  }

  if (desgravamen_clp < 0) throw new InputError("desgravamen_clp must be non-negative");

  const incendio_uf = clpToUf(incendio_clp, uf_clp_day);
  const desgravamen_uf = clpToUf(desgravamen_clp, uf_clp_day);
  const total_seguros_clp = incendio_clp + desgravamen_clp;
  const total_seguros_uf = roundUf4(incendio_uf + desgravamen_uf);

  // The scheduled amortización is split off the bank's cuota mínima (min_uf); the rest of
  // the payment is prepago (amortización extra). min_uf is a statement figure the user
  // enters — there is no model-rate fallback (the scenario formula diverges by a few CLP,
  // which is exactly the misallocation bug this replaced). When the caller instead supplies
  // amortización extra directly (e.g. recompute of an already-split row), that wins and
  // min_uf is display-only.
  const min_uf =
    rawInput.min_uf != null && Number.isFinite(rawInput.min_uf) ? rawInput.min_uf : null;
  if (min_uf != null && min_uf <= 0) {
    throw new InputError("min_uf must be a positive number when provided");
  }
  const max_uf =
    rawInput.max_uf != null && Number.isFinite(rawInput.max_uf) ? rawInput.max_uf : null;
  if (max_uf != null && max_uf <= 0) {
    throw new InputError("max_uf must be a positive number when provided");
  }
  requireLoanCoins({ min_uf, max_uf, credito_restante_uf: rawInput.credito_restante_uf ?? null }, loanCurrency);

  let amortizacion_clp: number;
  let amortizacion_ext_clp: number;
  if (explicitAmortExt) {
    amortizacion_ext_clp = roundPay(rawInput.amortizacion_ext_clp!);
    amortizacion_clp = roundPay(pago_clp - interes_clp - incendio_clp - desgravamen_clp - amortizacion_ext_clp - unexplained_clp);
    if (amortizacion_clp < 0) {
      throw new InputError(
        `Negative amortización: pago ${pago_clp} − interés ${interes_clp} − incendio ${incendio_clp} − desgravamen ${desgravamen_clp} − prepago ${amortizacion_ext_clp} = ${amortizacion_clp}`
      );
    }
  } else {
    if (min_uf == null) {
      throw new InputError(
        "Cannot split amortización: enter the cuota mínima (min_uf) from the statement, or supply amortización extra directly"
      );
    }
    const split = splitAmortFromMinPayment(
      pago_clp,
      interes_clp,
      incendio_clp,
      desgravamen_clp,
      min_uf,
      total_seguros_uf,
      uf_clp_day,
      roundPay
    );
    amortizacion_clp = split.amortizacion_clp;
    amortizacion_ext_clp = split.amortizacion_ext_clp;
  }

  const componentSum =
    interes_clp + incendio_clp + desgravamen_clp + amortizacion_clp + amortizacion_ext_clp + unexplained_clp;
  if (Math.abs(componentSum - pago_clp) > PAYMENT_RECONCILE_TOLERANCE_CLP) {
    throw new InputError(
      `Payment components (${componentSum}) do not match pago_clp (${pago_clp}) within ±${PAYMENT_RECONCILE_TOLERANCE_CLP} CLP`
    );
  }

  const interes_uf = clpToUf(interes_clp, uf_clp_day);
  const amortizacion_uf = clpToUf(amortizacion_clp, uf_clp_day);
  const amortizacion_ext_uf =
    amortizacion_ext_clp > 0 ? clpToUf(amortizacion_ext_clp, uf_clp_day) : null;
  const pago_uf = clpToUfPago(pago_clp, uf_clp_day);

  const credito_restante_derived_uf = roundUf4(
    balanceBeforeUf - amortizacion_uf - (amortizacion_ext_uf ?? 0)
  );
  // The bank's printed «crédito restante» wins over the derivation: the bank amortizes in
  // UF at higher precision than 4-decimal CLP→UF conversion can reproduce, and without the
  // override the ±0,0001 residue becomes next month's balance-before and drifts.
  const statedCreditoRestanteUf =
    rawInput.credito_restante_uf != null && Number.isFinite(rawInput.credito_restante_uf)
      ? rawInput.credito_restante_uf
      : null;
  if (statedCreditoRestanteUf != null) {
    if (statedCreditoRestanteUf < 0) {
      throw new InputError("credito_restante_uf must be non-negative when provided");
    }
    const gap = Math.abs(statedCreditoRestanteUf - credito_restante_derived_uf);
    if (gap > CREDITO_RESTANTE_OVERRIDE_TOLERANCE_UF) {
      throw new InputError(
        `Stated crédito restante ${statedCreditoRestanteUf} UF is ${gap.toFixed(4)} UF away from the derived ${credito_restante_derived_uf} UF (max ${CREDITO_RESTANTE_OVERRIDE_TOLERANCE_UF})`
      );
    }
  }
  const credito_restante_uf = statedCreditoRestanteUf ?? credito_restante_derived_uf;
  if (credito_restante_uf < 0) {
    throw new InputError(`Negative crédito restante UF after payment: ${credito_restante_uf}`);
  }

  // Gross (tasación) is an observed value carried forward from the prior ledger row —
  // net equity is the derived quantity. Fail fast when the ledger lacks it.
  const grossUf = prior?.valor_vivienda_uf ?? null;
  if (grossUf == null) {
    throw new Error(
      "Cannot resolve valor vivienda UF: prior ledger row lacks valor_vivienda_uf"
    );
  }
  const rowsSoFar = [...ledger.filter((r) => deptoLedgerChronoCompare(r, { cuota, occurred_on, credito_restante_uf }) < 0), { cuota, credito_restante_uf, loan_currency: loanCurrency }];
  const owed_uf = requireAt(owedAfterRows(rowsSoFar, terms), rowsSoFar.length - 1, "what is owed after the payment");
  if (owed_uf == null) throw new Error("a payment with a balance leaves nothing stated as owed");
  const valor_neto_uf = roundUf4(Math.max(0, grossUf - owed_uf));
  const restante_clp = roundPay(credito_restante_uf * uf_clp_day);
  const valor_neto_clp = roundPay(valor_neto_uf * uf_clp_day);
  const valor_vivienda_clp = roundPay(grossUf * uf_clp_day);

  const priorRestanteClp = prior?.restante_clp ?? roundPay(balanceBeforeUf * uf_clp_day);
  const priorValorNetoClp = prior?.valor_neto_clp ?? null;
  const priorPagadoNetoUf = prior?.pagado_neto_uf ?? 0;
  const priorPagoAcum = prior?.pago_acumulado_clp ?? 0;
  const priorAmortAcum = prior?.amort_acum_clp ?? 0;
  const priorInteresAcum = prior?.interes_acum_clp ?? 0;

  const pagado_neto_uf = roundUf4(
    priorPagadoNetoUf + amortizacion_uf + (amortizacion_ext_uf ?? 0)
  );
  const pago_acumulado_clp = priorPagoAcum + pago_clp;
  const amort_acum_clp = priorAmortAcum + amortizacion_clp + amortizacion_ext_clp;
  const interes_acum_clp = priorInteresAcum + interes_clp;

  const input: MortgagePaymentInput = {
    occurred_on,
    pago_clp,
    interes_clp,
    incendio_clp,
    desgravamen_clp,
    cuota,
    min_uf,
    max_uf,
    amortizacion_ext_clp: amortizacion_ext_clp > 0 ? amortizacion_ext_clp : null,
    credito_restante_uf: statedCreditoRestanteUf,
  };

  const sheetBase: DeptoMortgageSheetRow = {
    cuota,
    occurred_on,
    loan_currency: loanCurrency,
    payment_currency: paymentCurrency,
    pago_clp,
    pago_uf,
    pct_dividendo: null,
    uf_clp_day,
    mm_pct: null,
    yy_pct: null,
    tasa_plus: null,
    credito_restante_uf,
    owed_uf,
    pct_credito_uf: null,
    restante_clp,
    pct_de_total: null,
    delta_credito_clp: restante_clp - priorRestanteClp,
    valor_neto_uf,
    valor_neto_clp,
    pagado_neto_uf,
    delta_valor_neto_clp:
      priorValorNetoClp != null ? valor_neto_clp - priorValorNetoClp : null,
    valor_vivienda_uf: grossUf,
    valor_vivienda_clp,
    min_uf,
    max_uf,
    incendio_clp,
    incendio_uf,
    desgravamen_clp,
    desgravamen_uf,
    total_seguros_uf,
    total_seguros_clp,
    seguros_interes_uf: roundUf4(total_seguros_uf + interes_uf),
    seguros_interes_clp: total_seguros_clp + interes_clp,
    amortizacion_clp,
    amortizacion_uf,
    amortizacion_ext_clp: amortizacion_ext_clp > 0 ? amortizacion_ext_clp : null,
    amortizacion_ext_uf,
    amortizacion_total_uf: sumPresent(roundUf4, amortizacion_uf, amortizacion_ext_uf),
    amortizacion_total_clp: amortizacion_clp + amortizacion_ext_clp,
    prepayment_charge_clp: null,
    prepayment_charge_uf: null,
    interes_clp,
    interes_uf,
    delta_credito_amort_clp: null,
    interes_oculto_clp: null,
    interes_oculto_b_clp: null,
    interes_real_clp: null,
    interes_calculado_uf: null,
    amort_interes_text: null,
    pago_acumulado_clp,
    amort_acum_clp,
    interes_acum_clp,
  };

  const analyticsMeta = mortgageAnalyticsMetaFromLedger(ledger, terms);
  const analytics = computeMortgagePaymentAnalytics(
    sheetBase,
    prior,
    [...ledger, sheetBase],
    analyticsMeta
  );
  const sheet: DeptoMortgageSheetRow = { ...sheetBase, ...analytics };

  return {
    sheet,
    input,
    desgravamen_default_clp,
    desgravamen_used_override,
    credito_restante_derived_uf,
    credito_restante_used_override: statedCreditoRestanteUf != null,
  };
}
