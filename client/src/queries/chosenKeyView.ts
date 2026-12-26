/**
 * A raw query whose key is what the viewer picked (a tax year), as its page draws it. While another
 * choice's payload is held as placeholder it is drawn dimmed; a choice that failed shows its error.
 *
 * A refetch puts a failed query that has no data back to pending without its error, and the
 * placeholder would then draw the previous choice's figures under the choice that failed, on every
 * refetch. So a failure stays until that same choice succeeds (`heldUnitPayload.ts`, rule 3, for the
 * held queries).
 */
import { useState } from "react";
import { queryLoadError, queryShowsLoading } from "./pageShapeReady";

type ChosenKey = string | number | null;
type ChosenQuery<T> = { data: T | undefined; error: unknown; isPending: boolean; isPlaceholderData: boolean };
export type ChosenFailure = { key: ChosenKey; error: unknown };
export type ChosenKeyView<T> = { data: T | undefined; error: unknown; loading: boolean };

/** What to draw of `q`, asked for `key`, and the failure to remember (the same object when nothing changed). */
export function chosenKeyView<T>(
  q: ChosenQuery<T>,
  key: ChosenKey,
  failure: ChosenFailure | null
): { view: ChosenKeyView<T>; failure: ChosenFailure | null } {
  const loading = queryShowsLoading(q);
  const error = queryLoadError(q);
  if (loading) {
    if (failure?.key === key) return { view: { data: undefined, error: failure.error, loading: false }, failure };
    return { view: { data: q.data, error: null, loading: true }, failure };
  }
  if (error) {
    const same = failure?.key === key && failure.error === error;
    return { view: { data: undefined, error, loading: false }, failure: same ? failure : { key, error } };
  }
  return { view: { data: q.data, error: null, loading: false }, failure: failure?.key === key ? null : failure };
}

export function useChosenKeyView<T>(q: ChosenQuery<T>, key: ChosenKey): ChosenKeyView<T> {
  const [failure, setFailure] = useState<ChosenFailure | null>(null);
  const next = chosenKeyView(q, key, failure);
  if (next.failure !== failure) setFailure(next.failure);
  return next.view;
}
