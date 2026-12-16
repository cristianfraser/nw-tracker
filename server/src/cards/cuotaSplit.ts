/**
 * How an issuer splits a plan's principal into cuotas, and the one question every cuota matcher
 * asks of it: is this printed cuota one of the plan's cuotas? Pure arithmetic in the plan
 * currency's smallest coin (`minorDigits`: 0 for pesos, 2 for dollars and euros), no database, so
 * the key resolver (`flows/flowKeyResolve.ts`, which reads through a handle of its own) shares it.
 *
 * A cuota is matched exactly — to the coin — against the amounts the plan can print, never within
 * a band: the cuotas the statements printed for the plan (an interest plan's cuotas are no split of
 * its total, and a plan's stored total can be a coin off the principal its cuotas were split from),
 * and the issuer's split of its total — the regular cuota and the last one, which absorbs the
 * remainder (up to N − 1 coins from the regular cuota). An issuer whose split no stored statement
 * evidences (`CcCuotaSplitRule.evidenced`) is matched by either split.
 */
import type { CcCuotaSplit } from "../ccIssuers.js";
import { requireAt } from "../requireAt.js";

/** An issuer's split as the matchers read it: its rule, and whether the stored statements evidence it (`CcIssuerDef.cuota_split_evidenced`). */
export type CcCuotaSplitRule = { split: CcCuotaSplit; evidenced: boolean };

const SPLITS: readonly CcCuotaSplit[] = ["floor_last_absorbs", "round_half_up_last_absorbs"];

/**
 * Split principal into `n` cuotas by the issuer's rule, in the plan currency's smallest coin
 * (`minorDigits`: 0 for pesos, 2 for dollars): each cuota principal ÷ n rounded down to the coin
 * (`floor_last_absorbs`, the default) or half up (`round_half_up_last_absorbs`), the last cuota
 * absorbing what is left. In pesos that is whole-peso arithmetic; in dollars, cents. The cuotas
 * sum to the principal exactly, by construction. Throws on a principal that cannot be split into
 * `n` positive cuotas (fewer coins than cuotas, or a half-up regular cuota that leaves the last at
 * zero or below): such a plan is corrupt input.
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
  const last = minor - base * (installmentCount - 1);
  if (base <= 0 || last <= 0) {
    throw new Error(
      `a principal of ${principal} cannot be split into ${installmentCount} positive cuotas (${split}): the plan is corrupt`
    );
  }
  const out = Array.from({ length: installmentCount }, () => base / coin);
  out[installmentCount - 1] = last / coin;
  return out;
}

/** A plan as the cuota matchers read it: its total and count (in its currency), its issuer's split, the cuotas statements printed for it. */
export type PlanCuotaFacts = {
  total: number;
  cuotas: number;
  split: CcCuotaSplitRule;
  /** The cuota amounts the statements printed for the plan (`cc_installment_payments`); empty when none. */
  printedCuotas: readonly number[];
};

function toMinor(amount: number, minorDigits: number): number {
  // A cuota stated in cents is read in whole cents (30,10 × 100 is not exactly 3010 in floats).
  return Math.round(amount * 10 ** minorDigits);
}

/**
 * Whether `cuota` (in the plan's currency, counted in `minorDigits`) is one of the plan's cuotas: one
 * of the cuotas statements printed for it, or one of the amounts its issuer's split of its total gives
 * (the regular cuota or the last; either split when the issuer's is not evidenced) — to the coin.
 */
export function printedCuotaFitsPlan(plan: PlanCuotaFacts, cuota: number, minorDigits: number): boolean {
  return printedCuotaMatcher(plan, minorDigits)(cuota);
}

/**
 * {@link printedCuotaFitsPlan} for one plan asked about many cuotas (a scan of lines × plans): the
 * plan's printed cuotas and each split are computed once, on the first question that reaches them
 * (in the same order, so a corrupt plan's split throws exactly where it did), then looked up.
 */
export function printedCuotaMatcher(plan: PlanCuotaFacts, minorDigits: number): (cuota: number) => boolean {
  const rules = plan.split.evidenced ? [plan.split.split] : SPLITS;
  let printed: ReadonlySet<number> | undefined;
  const splits: (ReadonlySet<number> | undefined)[] = [];
  const minorSet = (amounts: readonly number[]) => new Set(amounts.map((a) => toMinor(a, minorDigits)));
  return (cuota) => {
    const c = toMinor(cuota, minorDigits);
    // A set finds NaN where `===` never matched it: a cuota that is no number matches nothing.
    const isNumber = !Number.isNaN(c);
    printed ??= minorSet(plan.printedCuotas);
    if (isNumber && printed.has(c)) return true;
    for (let i = 0; i < rules.length; i++) {
      const split = (splits[i] ??= minorSet(splitPrincipalIntoCuotaAmounts(plan.total, plan.cuotas, minorDigits, requireAt(rules, i, "split rules"))));
      if (isNumber && split.has(c)) return true;
    }
    return false;
  };
}
