/**
 * A view that could not load. Where the message boxes are the app's (`messageBox.tsx`): an error
 * box with OK, once per visit of the page, says why — once; where it stood, the view keeps only the
 * quiet words an empty list would have, so it is not left blank after OK. Elsewhere the one red line. A failed background refetch (the query still holds data) opens no box.
 *
 * What a new install does not have yet (`ApiStatusError.missing`) is no failure: its muted sentence, and no box.
 *
 * The box words the failure itself: the server's own text is never shown.
 */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { ApiStatusError } from "../../api";
import { useTranslation } from "../../i18n";
import { PageTitleRow } from "../layout/PageTitleRow";
import { alertBox, useMessageBoxStyle } from "./messageBox";

/** Each visit's (`location.key`) box, resolved by its OK: a refetch that fails again opens none. */
const shownOn = new Map<string, Promise<unknown>>();

export function LoadError({
  error,
  line,
  message,
  muted = false,
  quiet = false,
  boxOnly = false,
  title,
}: {
  error: unknown;
  /** The one-line presentation's text, when it is not the error's own message. */
  line?: string;
  /** The box's sentence, when the view knows better than the error (a page that does not exist). */
  message?: string;
  /** The line is not red. */
  muted?: boolean;
  /** No box: the view is behind something else (the demo's About page). */
  quiet?: boolean;
  /** The view words the failure itself: only the box is added. */
  boxOnly?: boolean;
  /** The page's title, when the line is all the page has: under a box the window stays a window. */
  title?: string;
}) {
  const { t } = useTranslation();
  const boxed = useMessageBoxStyle() === "app";
  const { key } = useLocation();
  const queries = useQueryClient().getQueryCache();

  const missing = error instanceof ApiStatusError ? error.missing : null;

  // A client-side failure (the server unreachable or outdated) is already worded for the user.
  const sentence =
    message ??
    (error instanceof ApiStatusError
      ? t(error.status === 404 ? "loadError.notFound" : "loadError.body")
      : error instanceof Error
        ? error.message
        : t("loadError.body"));

  // The quiet words wait for the box to close: the message is shown once at a time.
  const [closedOn, setClosedOn] = useState<string | null>(null);

  useEffect(() => {
    if (!boxed || quiet || missing) return;
    let box = shownOn.get(key);
    if (!box) {
      if (error && queries.getAll().some((q) => q.state.error === error && q.state.data !== undefined)) {
        setClosedOn(key);
        return;
      }
      box = alertBox({ title: t("messageBox.appTitle"), message: sentence, icon: "error" });
      shownOn.set(key, box);
    }
    void box.then(() => setClosedOn(key));
  }, [boxed, quiet, missing, key, sentence, t, error, queries]);

  if (boxOnly) return null;
  if (missing) {
    return (
      <>
        {title === undefined ? null : <PageTitleRow title={title} />}
        <p className="muted">{t(missing.key, missing.params)}</p>
      </>
    );
  }
  if (boxed) {
    return (
      <>
        {title === undefined ? null : <PageTitleRow title={title} />}
        {/* No box (`quiet`): the sentence is the only message there is. */}
        {quiet ? <p>{sentence}</p> : closedOn === key ? <p className="load-failed">{t("common.loadFailed")}</p> : null}
      </>
    );
  }
  return (
    <p className={muted ? "muted" : "error"}>{line ?? (error instanceof Error ? error.message : t("common.loadFailed"))}</p>
  );
}
