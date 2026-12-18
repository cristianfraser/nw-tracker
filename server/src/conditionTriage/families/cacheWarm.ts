/**
 * `cache-warm` (docs/everything-attention-plan.md §3.4): the cache warm has not completed. Tier
 * `rules`: its rule reads the warm's stored error (`stackError.ts`). The warm's error is kept
 * under the key as its site (`storeConditionError`, `noteWarmLaneOutcome`).
 */
import { latestStoredErrorAtSite } from "../../runtimeErrors.js";
import { stackErrorFamily, type StoredError } from "./stackError.js";

function storedError(key: string): StoredError | null {
  const row = latestStoredErrorAtSite(key);
  if (row == null) return null;
  const { hash, sample_stack, ...rest } = row;
  return { ...rest, ref: `runtime_error_signatures:${hash}`, stack: sample_stack };
}

export const cacheWarmFamily = stackErrorFamily(
  storedError,
  "The warm threw no error yet: only an error kept as structured data (class, stack) gives a rule something to point at."
);
