import type { TFunction } from "i18next";
import type { MortgageCompletenessEntryDto } from "../../types";

/** The names of mortgage fields (`mortgageFields.ts` in the contracts), as one list for a sentence. */
export function mortgageFieldNames(t: TFunction, fields: MortgageCompletenessEntryDto["missing_required"]): string {
  return fields.map((f) => t(`mortgageFields.${f}`)).join(", ");
}
