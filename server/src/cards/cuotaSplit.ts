/**
 * How an issuer splits a plan's principal into cuotas, and the one question every cuota matcher
 * asks of it: is this printed cuota one of the plan's cuotas? Pure arithmetic in the plan
 * currency's smallest coin (`minorDigits`: 0 for pesos, 2 for dollars and euros), no database, so
 * the key resolver (`flows/flowKeyResolve.ts`, which reads through a handle of its own) shares it.
 *
 * A cuota is matched exactly — to the coin — against the amounts the plan can print, never within
 * a band: the issuer's split gives a regular cuota and a last one that absorbs the remainder (which
 * may differ from the regular cuota by up to N − 1 coins), and a plan with interest prints cuotas no
 * split of its total gives, so its own printed cuotas count too.
 */
import type { CcCuotaSplit } from "../ccIssuers.js";

/**
 * Split principal into `n` cuotas by the issuer's rule, in the plan currency's smallest coin
 * (`minorDigits`: 0 for pesos, 2 for dollars): each cuota principal ÷ n rounded down to the coin
 * (`floor_last_absorbs`, the default) or half up (`round_half_up_last_absorbs`, Santander), the
 * last cuota absorbing what is left. In pesos that is whole-peso arithmetic; in dollars, cents.
 * The cuotas sum to the principal exactly, by construction.
 */
export function splitPrincipalIntoCuotaAmounts(
  principal: number,
  installmentCount: number,
  minorDigits: number,
  split: CcCuotaSplit = "floor_last_absorbs"
): number[] {
  if (installmentCount <= 0 || principal <= 0) return [];
  const coin = 10 ** minorDigits;
  const minor = Math.round(principal * coin);
  const share = minor / installmentCount;
  const base = split === "round_half_up_last_absorbs" ? Math.floor(share + 0.5) : Math.floor(share);
  const out = Array.from({ length: installmentCount }, () => base / coin);
  out[installmentCount - 1] = (minor - base * (installmentCount - 1)) / coin;
  return out;
}

/** A plan as the cuota matchers read it: its total and count (in its currency), its issuer's split, the cuotas statements printed for it. */
export type PlanCuotaFacts = {
  total: number;
  cuotas: number;
  split: CcCuotaSplit;
  /** The cuota amounts the statements printed for the plan (`cc_installment_payments`); empty when none. */
  printedCuotas: readonly number[];
};

function toMinor(amount: number, minorDigits: number): number {
  // A cuota stated in cents is read in whole cents (30,10 × 100 is not exactly 3010 in floats).
  return Math.round(amount * 10 ** minorDigits);
}

/**
 * Whether `cuota` (in the plan's currency, counted in `minorDigits`) is one of the plan's cuotas: one
 * of the amounts its issuer's split of its total gives (the regular cuota or the last), or one of the
 * cuotas statements printed for it (an interest plan's cuotas are no split of its total) — to the coin.
 */
export function printedCuotaFitsPlan(plan: PlanCuotaFacts, cuota: number, minorDigits: number): boolean {
  const c = toMinor(cuota, minorDigits);
  if (plan.printedCuotas.some((p) => toMinor(p, minorDigits) === c)) return true;
  return splitPrincipalIntoCuotaAmounts(plan.total, plan.cuotas, minorDigits, plan.split).some((a) => toMinor(a, minorDigits) === c);
}
