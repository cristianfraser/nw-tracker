import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Button } from "@crfrsr/ui";
import type { AppMessageDto, AppMessageOpenCondition, AppMessagesAttentionResponse } from "../../types";
import { DEMO_TRIAGE_FIXES_OPEN } from "../../demoEdits";
import { DEMO_BUILD } from "../../dashboardPath";
import { useMarkMessageReadMutation, useMarkMessagesReadMutation, useResolveMessageConditionMutation } from "../../queries/hooks";
import { formatWhen } from "../../storedInstant";
import { activityJobHref } from "../activity/activityTarget";
import { CardSplitQuestion } from "./CardSplitQuestion";
import { StateBonusQuestion } from "./StateBonusQuestion";
import { UnverifiedStatementQuestion } from "../credit-card/UnverifiedStatement";
import { AcknowledgedConditions } from "./AcknowledgedConditions";
import { FundNameQuestion } from "./FundNameQuestion";
import { MessageList } from "./MessageList";
import { TriageBlock, TriageStatusWord } from "./TriageBlock";
import styles from "./AttentionPanel.module.css";

/**
 * «Needs attention»: the server's open conditions (each once, its newest message, listed until it
 * ends, read or not) and then its unread one-shot findings, every one at once. An opened condition
 * says how often it was reported and since when, and can be resolved by hand; an opened unread
 * one-shot finding can be marked read on its own. «Mark all read» shows
 * while the server says anything listed is unread; the open conditions stay. A message a listed job
 * caused opens that job in the page's drawer. With nothing listed it says all is clear.
 * What was closed by hand and is still true is listed below, apart.
 */
export function AttentionPanel({
  attention,
  listedJobIds,
  loading,
}: {
  attention: AppMessagesAttentionResponse | undefined;
  /** The jobs the job queue shows: only those can be linked to. */
  listedJobIds: ReadonlySet<number>;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const markRead = useMarkMessagesReadMutation();
  const markOneRead = useMarkMessageReadMutation();
  const resolve = useResolveMessageConditionMutation();
  const conditions = new Map<number, AppMessageOpenCondition>((attention?.open ?? []).map((c) => [c.message.id, c]));
  const rows = attention ? [...attention.open.map((c) => c.message), ...attention.unread] : [];
  // The demo's messages are shared by every visitor and its database is read-only: nothing to mark or resolve.
  const canWrite = !DEMO_BUILD;
  // A fix may be previewed, applied, undone or set aside there too (the demo restores itself afterwards).
  const mayApply = canWrite || DEMO_TRIAGE_FIXES_OPEN;
  const extra = (row: AppMessageDto) => {
    const condition = conditions.get(row.id);
    const jobLink =
      row.job_id != null && listedJobIds.has(row.job_id) ? (
        <p className={styles.jobLink}>
          <Link to={activityJobHref(row.job_id)}>{t("activity.attention.showJob", { id: row.job_id })}</Link>
        </p>
      ) : null;
    if (!condition) {
      if (!canWrite || row.kind !== "notification" || row.read_at != null) return jobLink;
      const marking = markOneRead.isPending && markOneRead.variables === row.id;
      return (
        <>
          {jobLink}
          <div className={styles.actions}>
            <Button variant="secondary" size="sm" disabled={markOneRead.isPending} onClick={() => markOneRead.mutate(row.id)}>
              {marking ? t("activity.attention.markReadPending") : t("activity.attention.markOneRead")}
            </Button>
          </div>
        </>
      );
    }
    const key = condition.message.condition_key;
    const resolving = resolve.isPending && resolve.variables === key;
    return (
      <>
        {condition.open_count > 1 ? (
          <p className={styles.repeated}>
            {t("activity.attention.repeated", { count: condition.open_count, since: formatWhen(condition.since) })}
          </p>
        ) : null}
        {jobLink}
        {condition.fund_name_question ? <FundNameQuestion question={condition.fund_name_question} canWrite={canWrite} /> : null}
        {condition.card_split_question ? <CardSplitQuestion question={condition.card_split_question} canWrite={canWrite} /> : null}
        {condition.state_bonus_question ? <StateBonusQuestion question={condition.state_bonus_question} canWrite={canWrite} /> : null}
        {condition.unverified_statements ? <UnverifiedStatementQuestion statements={condition.unverified_statements} canWrite={canWrite} /> : null}
        <TriageBlock condition={condition} canWrite={canWrite} mayApply={mayApply} />
        {canWrite && key != null ? (
          <div className={styles.actions}>
            <Button
              variant="secondary"
              size="sm"
              disabled={resolve.isPending}
              onClick={() => resolve.mutate(key)}
            >
              {resolving ? t("activity.attention.resolvePending") : t("activity.attention.resolve")}
            </Button>
          </div>
        ) : null}
      </>
    );
  };
  const statusExtra = (row: AppMessageDto) => {
    const condition = conditions.get(row.id);
    return condition ? <TriageStatusWord condition={condition} /> : null;
  };
  const canMarkRead = canWrite && attention != null && attention.has_unread;
  return (
    <>
      {DEMO_BUILD ? <p className="muted">{t("activity.attention.demoTriageNote")}</p> : null}
      <MessageList rows={rows} showAll extra={extra} statusExtra={statusExtra} emptyLabel={t("activity.attention.allClear")} loading={loading} />
      {canMarkRead ? (
        <div className={styles.actions}>
          <Button variant="secondary" size="sm" disabled={markRead.isPending} onClick={() => markRead.mutate()}>
            {markRead.isPending ? t("activity.attention.markReadPending") : t("activity.attention.markRead")}
          </Button>
        </div>
      ) : null}
      {markRead.error ? <p className="error">{markRead.error.message}</p> : null}
      {markOneRead.error ? <p className="error">{markOneRead.error.message}</p> : null}
      {resolve.error ? <p className="error">{resolve.error.message}</p> : null}
      <AcknowledgedConditions conditions={attention?.acknowledged ?? []} canWrite={canWrite} />
    </>
  );
}
