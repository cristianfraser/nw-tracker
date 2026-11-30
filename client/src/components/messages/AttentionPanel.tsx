import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Button } from "@crfrsr/ui";
import type { AppMessageDto, AppMessagesAttentionResponse } from "../../types";
import { DEMO_BUILD } from "../../dashboardPath";
import { useMarkMessagesReadMutation } from "../../queries/hooks";
import { jobRowAnchor } from "../sync/jobRowAnchor";
import { MessageList } from "./MessageList";
import styles from "./AttentionPanel.module.css";

/**
 * «Needs attention»: the server's open conditions (listed until each ends, read or not) and then
 * its unread one-shot findings, every one at once. «Mark all read» clears the findings; the open
 * conditions stay. A message a listed job caused links to that job's row. With nothing listed it
 * says all is clear.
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
  const rows = attention ? [...attention.open, ...attention.unread] : [];
  const jobLink = (row: AppMessageDto) =>
    row.job_id != null && listedJobIds.has(row.job_id) ? (
      <p className={styles.jobLink}>
        <Link to={{ hash: jobRowAnchor(row.job_id) }}>{t("activity.attention.showJob", { id: row.job_id })}</Link>
      </p>
    ) : null;
  // The demo's messages are shared by every visitor and its database is read-only: nothing to mark.
  const canMarkRead = !DEMO_BUILD && attention != null && attention.unread.length > 0;
  return (
    <>
      <MessageList rows={rows} showAll extra={jobLink} emptyLabel={t("activity.attention.allClear")} loading={loading} />
      {canMarkRead ? (
        <div className={styles.actions}>
          <Button variant="secondary" size="sm" disabled={markRead.isPending} onClick={() => markRead.mutate()}>
            {markRead.isPending ? t("activity.attention.markReadPending") : t("activity.attention.markRead")}
          </Button>
        </div>
      ) : null}
      {markRead.error ? <p className="error">{markRead.error.message}</p> : null}
    </>
  );
}
