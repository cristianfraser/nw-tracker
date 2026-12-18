/**
 * `error:<hash>` (docs/everything-attention-plan.md §2.2, §4.4): one error signature of the server,
 * kept in `runtime_error_signatures`. Tier `rules`: the signature's sample stack becomes code pointers
 * (`stackError.ts`). A signature whose site is the triage worker's own is never triaged (it would
 * loop): decided from the row's `site`, never from its message.
 */
import { isTriageWorkerErrorSite } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../../db.js";
import { stackErrorFamily, type StoredError } from "./stackError.js";

const PREFIX = "error:";

type SignatureRow = Omit<StoredError, "ref" | "stack"> & { hash: string; sample_stack: string | null };

function signatureRow(key: string): SignatureRow | null {
  if (!key.startsWith(PREFIX)) throw new Error(`error family: ${key} is not an error key`);
  return (
    (db
      .prepare(`SELECT hash, site, error_class, message_norm, sample_stack, count, first_seen, last_seen FROM runtime_error_signatures WHERE hash = ?`)
      .get(key.slice(PREFIX.length)) as SignatureRow | undefined) ?? null
  );
}

function storedSignature(key: string): StoredError {
  const row = signatureRow(key);
  if (row == null) throw new Error(`error family: runtime_error_signatures has no row for ${key}`);
  const { hash, sample_stack, ...rest } = row;
  return { ...rest, ref: `runtime_error_signatures:${hash}`, stack: sample_stack };
}

export const errorFamily = {
  ...stackErrorFamily(
    storedSignature,
    "A sample stack with a frame in this repository: the signature keeps none, so no rule can point at the code."
  ),
  neverTriaged: (key: string) => {
    const row = signatureRow(key);
    return row != null && isTriageWorkerErrorSite(row.site);
  },
};
