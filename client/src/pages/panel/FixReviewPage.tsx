import { useState } from "react";
import { DEMO_BUILD } from "../../dashboardPath";
import { useTranslation } from "react-i18next";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Button } from "@crfrsr/ui";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { canTakeFix, formatReviewValue, groupCaptures, orderedMoves, reviewFileUrl, unpredictedMoves } from "../../components/messages/fixReview";
import { loadableClass } from "../../components/ui/Loadable";
import { formatGroupedDecimal } from "../../format";
import { formatWhen } from "../../storedInstant";
import {
  useConditionFixReview,
  useConditionFixReviewAcknowledgeMutation,
  useConditionFixReviewBuildMutation,
  useConditionTriageNowMutation,
} from "../../queries/hooks";
import { queryLoadError } from "../../queries/pageShapeReady";
import styles from "./FixReviewPage.module.css";

const OPTIONS = ["a", "b", "c"] as const;

/**
 * The fix review of one option of one finding (docs/condition-triage-plan.md §4.6, §4.7): what the
 * problem was and what changes, the check run again, what moves, the pages before and after, and
 * the change in code. A data fix shows only the parts that apply; a code fix ends in «Take the fix».
 * The route is not registered on the demo build.
 */
export function FixReviewPage() {
  const { t } = useTranslation();
  const params = useParams();
  const [search] = useSearchParams();
  const findingId = Number(params.findingId);
  const optionParam = search.get("option");
  const option = OPTIONS.find((o) => o === optionParam) ?? null;
  const query = useConditionFixReview(findingId, option ?? "a", option != null);
  const build = useConditionFixReviewBuildMutation();
  const acknowledge = useConditionFixReviewAcknowledgeMutation();
  const again = useConditionTriageNowMutation();
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const review = query.data;
  const loadError = queryLoadError({ data: review, error: query.error });
  const key = review?.condition_key ?? null;
  const back = (
    <p>
      <Link to="/panel/activity">{t("activity.triage.review.back")}</Link>
    </p>
  );
  if (!Number.isInteger(findingId) || findingId <= 0 || option == null) return back;
  if (loadError) {
    return (
      <>
        {back}
        <p className="error">{loadError instanceof Error ? loadError.message : t("common.loadFailed")}</p>
      </>
    );
  }
  if (review === null) {
    return (
      <PageGridTile id="review">
        <h2 className="flow-section-title">{t("activity.triage.review.title")}</h2>
        {back}
        <p className="muted">{t("activity.triage.review.notFound")}</p>
        {DEMO_BUILD ? null : <Button size="sm" disabled={build.isPending} onClick={() => build.mutate({ id: findingId, option }, { onSuccess: () => void query.refetch() })}>
          {t("activity.triage.review.build")}
        </Button>}
        {build.error ? <p className="error">{build.error.message}</p> : null}
      </PageGridTile>
    );
  }
  const loading = review === undefined;
  const unpredicted = review ? unpredictedMoves(review) : [];
  const captures = review ? groupCaptures(review.captures) : { changed: [], unchanged: [] };
  const judgeBad = review?.judge != null && !review.judge.within_tolerance;
  const explanation = review?.explanation;
  const copyCommands = () => {
    if (!review?.take_commands) return;
    navigator.clipboard.writeText(review.take_commands.join("\n")).then(
      () => setCopied("ok"),
      () => setCopied("failed")
    );
  };
  return (
    <>
      <PageGridTile id="review">
        <h2 className="flow-section-title">{t("activity.triage.review.title")}</h2>
        {back}
        <div className={loadableClass(loading)} aria-busy={loading || undefined}>
          {review?.status === "building" ? <p className="muted">{t("activity.triage.review.building")}</p> : null}
          {review?.status === "failed" ? (
            <>
              <p className="error">{review.error ?? t("activity.triage.review.failed")}</p>
              {DEMO_BUILD ? null : <Button size="sm" disabled={build.isPending} onClick={() => build.mutate({ id: findingId, option })}>
                {t("activity.triage.review.build")}
              </Button>}
            </>
          ) : null}
          {review?.branch ? <p className="muted">{t("activity.triage.review.branch", { branch: review.branch })}</p> : null}
        </div>
      </PageGridTile>

      {explanation ? (
        <PageGridTile id="review-explanation">
          <h3>{t("activity.triage.review.explanationTitle")}</h3>
          <dl className={styles.explanation}>
            {(
              [
                ["whatWentWrong", explanation.what_went_wrong],
                ["why", explanation.why],
                ["theFix", explanation.the_fix],
                ["whatElse", explanation.what_else],
                ["theTest", explanation.the_test],
              ] as const
            )
              .filter(([, text]) => text !== "")
              .map(([k, text]) => (
                <div key={k}>
                  <dt>{t(`activity.triage.review.${k}`)}</dt>
                  <dd>{text}</dd>
                </div>
              ))}
          </dl>
        </PageGridTile>
      ) : null}

      {review?.judge ? (
        <PageGridTile id="review-check">
          <h3>{t("activity.triage.review.checkTitle")}</h3>
          <p className={judgeBad ? "error" : undefined}>
            {t("activity.triage.review.checkLine", {
              before: formatGroupedDecimal(review.judge.before_diff, 0, 6),
              after: formatGroupedDecimal(review.judge.after_diff, 0, 6),
            })}{" "}
            {judgeBad ? t("activity.triage.review.checkBad") : t("activity.triage.review.checkOk")}
          </p>
          {judgeBad && key != null && !DEMO_BUILD ? (
            <Button variant="secondary" size="sm" disabled={again.isPending} onClick={() => again.mutate(key)}>
              {t("activity.triage.investigateAgain")}
            </Button>
          ) : null}
          {again.error ? <p className="error">{again.error.message}</p> : null}
        </PageGridTile>
      ) : null}

      {review && review.status === "ready" ? (
        <PageGridTile id="review-moves">
          <h3>{t("activity.triage.review.movesTitle")}</h3>
          {unpredicted.length === 0 ? <p className="muted">{t("activity.triage.review.nothingElse")}</p> : null}
          <ul className={styles.moves}>
            {orderedMoves(review).map((m) => (
              <li key={`${m.endpoint}${m.path}`} className={m.predicted ? undefined : styles.unpredicted}>
                <span className={styles.moveTag}>{m.predicted ? "" : t("activity.triage.review.unpredicted")}</span>
                <code>{m.endpoint}</code>{" "}
                {t("activity.triage.review.moveLine", {
                  path: m.path,
                  before: formatReviewValue(m.before),
                  after: formatReviewValue(m.after),
                  interpolation: { escapeValue: false },
                })}
              </li>
            ))}
            {review.predicted_not_moved.map((m) => (
              <li key={`nm${m.endpoint}${m.path}`} className={styles.notMoved}>
                <span className={styles.moveTag}>{t("activity.triage.review.predictedNotMoved")}</span>
                <code>{m.endpoint}</code> {m.path}
              </li>
            ))}
          </ul>
        </PageGridTile>
      ) : null}

      {captures.changed.length > 0 || captures.unchanged.length > 0 ? (
        <PageGridTile id="review-captures">
          <h3>{t("activity.triage.review.capturesTitle")}</h3>
          {captures.changed.map((c) => (
            <div key={c.page} className={styles.page}>
              <h4>{c.page}</h4>
              <div className={styles.shots}>
                {(
                  [
                    ["before", c.gifBefore ?? c.before],
                    ["after", c.gifAfter ?? c.after],
                  ] as const
                ).map(([label, name]) =>
                  name ? (
                    <figure key={label}>
                      <figcaption>{t(`activity.triage.review.${label}`)}</figcaption>
                      <img src={reviewFileUrl(findingId, name)} alt={`${c.page}: ${t(`activity.triage.review.${label}`)}`} />
                    </figure>
                  ) : null
                )}
              </div>
              {c.diff ? (
                <figure>
                  <figcaption>{t("activity.triage.review.diff")}</figcaption>
                  <img className={styles.diffImage} src={reviewFileUrl(findingId, c.diff)} alt={`${c.page}: ${t("activity.triage.review.diff")}`} />
                </figure>
              ) : null}
            </div>
          ))}
          {captures.unchanged.length > 0 ? (
            <p className="muted">{t("activity.triage.review.unchangedPages", { pages: captures.unchanged.join(", ") })}</p>
          ) : null}
        </PageGridTile>
      ) : null}

      {review?.diff_text ? (
        <PageGridTile id="review-diff">
          <h3>{t("activity.triage.review.diffTitle")}</h3>
          <pre className={styles.diff}>{review.diff_text}</pre>
        </PageGridTile>
      ) : null}

      {review && review.kind === "code" && review.status === "ready" ? (
        <PageGridTile id="review-take">
          {review.take_commands == null ? (
            <p className="muted">{t("activity.triage.review.noRemote")}</p>
          ) : (
            <>
              {unpredicted.length > 0 && review.acknowledged_at == null ? (
                <>
                  <p className="muted">{t("activity.triage.review.takeBlocked")}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={acknowledge.isPending}
                    onClick={() => acknowledge.mutate({ id: findingId, option })}
                  >
                    {acknowledge.isPending ? t("activity.triage.review.acknowledgePending") : t("activity.triage.review.acknowledge")}
                  </Button>
                </>
              ) : null}
              {review.acknowledged_at ? (
                <p className="muted">{t("activity.triage.review.acknowledgedAt", { when: formatWhen(review.acknowledged_at) })}</p>
              ) : null}
              <div className={styles.buttons}>
                <Button size="sm" disabled={!canTakeFix(review)} onClick={copyCommands}>
                  {copied === "ok" ? t("activity.triage.review.takeCopied") : t("activity.triage.review.takeFix")}
                </Button>
              </div>
              {copied === "failed" ? <p className="error">{t("activity.triage.option.copyFailed")}</p> : null}
              {acknowledge.error ? <p className="error">{acknowledge.error.message}</p> : null}
            </>
          )}
        </PageGridTile>
      ) : null}
    </>
  );
}
