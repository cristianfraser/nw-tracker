/**
 * `check-failed:<check>[:<part>]` (docs/everything-attention-plan.md §2.3): a check that could not
 * run. Tier `rules`: its rule reads the check's stored error (`stackError.ts`). The check's error is
 * kept under the key as its site (`storeConditionError`, `reportCheckFailed`).
 */
import { errorStoredUnderKey, stackErrorFamily } from "./stackError.js";

export const checkFailedFamily = stackErrorFamily(
  errorStoredUnderKey,
  "The check threw no error yet: only an error kept as structured data (class, stack) gives a rule something to point at."
);
