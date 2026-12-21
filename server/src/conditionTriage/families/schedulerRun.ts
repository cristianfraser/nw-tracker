/**
 * `scheduler-run:<job>` (docs/everything-attention-plan.md §2.1): a scheduled job whose runs fail.
 * Tier `rules`: its rule reads the failing run's stored error (`stackError.ts`). The kernel keeps a
 * thrown run's error under the key as its site (`storeConditionError`); a run that only returned
 * `failed` keeps none and falls to the «no coded rule fits» finding.
 */
import { errorStoredUnderKey, stackErrorFamily } from "./stackError.js";

export const schedulerRunFamily = stackErrorFamily(
  errorStoredUnderKey,
  "The failing run threw no error yet: only an error kept as structured data (class, stack) gives a rule something to point at."
);
