/**
 * `check-failed:<check>[:<part>]` (docs/everything-attention-plan.md §2.3): a check that could not
 * run. Tier `rules`: its rule reads the check's stored error (`stackError.ts`). The check's error is
 * kept under the key as its site (`storeConditionError`, `reportCheckFailed`).
 */
import { latestStoredErrorAtSite } from "../../runtimeErrors.js";
import { stackErrorFamily, type StoredError } from "./stackError.js";

function storedError(key: string): StoredError | null {
  const row = latestStoredErrorAtSite(key);
  if (row == null) return null;
  const { hash, sample_stack, ...rest } = row;
  return { ...rest, ref: `runtime_error_signatures:${hash}`, stack: sample_stack };
}

export const checkFailedFamily = stackErrorFamily(
  storedError,
  "The check threw no error yet: only an error kept as structured data (class, stack) gives a rule something to point at."
);
