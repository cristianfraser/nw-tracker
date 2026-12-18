/**
 * `scheduler-run:<job>` (docs/everything-attention-plan.md §2.1): a scheduled job whose runs fail.
 * Tier `rules`: its rule reads the failing run's stored error (`stackError.ts`). The kernel keeps a
 * thrown run's error under the key as its site (`storeConditionError`); a run that only returned
 * `failed` keeps none and falls to the «no coded rule fits» finding.
 */
import { latestStoredErrorAtSite } from "../../runtimeErrors.js";
import { stackErrorFamily, type StoredError } from "./stackError.js";

function storedError(key: string): StoredError | null {
  const row = latestStoredErrorAtSite(key);
  if (row == null) return null;
  const { hash, sample_stack, ...rest } = row;
  return { ...rest, ref: `runtime_error_signatures:${hash}`, stack: sample_stack };
}

export const schedulerRunFamily = stackErrorFamily(
  storedError,
  "The failing run threw no error yet: only an error kept as structured data (class, stack) gives a rule something to point at."
);
