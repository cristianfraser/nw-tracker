/**
 * `cache-warm` (docs/everything-attention-plan.md §3.4): the cache warm has not completed. Tier
 * `rules`: its rule reads the warm's stored error (`stackError.ts`). The warm's error is kept
 * under the key as its site (`storeConditionError`, `noteWarmLaneOutcome`).
 */
import { errorStoredUnderKey, stackErrorFamily } from "./stackError.js";

export const cacheWarmFamily = stackErrorFamily(
  errorStoredUnderKey,
  "The warm threw no error yet: only an error kept as structured data (class, stack) gives a rule something to point at."
);
