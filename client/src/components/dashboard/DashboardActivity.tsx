import { Link } from "react-router-dom";
import { cn } from "../../cn";
import { activityFeedRows, type ActivityFeedRow } from "../../dashboardActivityRows";
import { useTranslation } from "../../i18n";
import { useIngestRunsStatus, useJobQueue, useMessagesAttention } from "../../queries/hooks";
import { formatWhen } from "../../storedInstant";
import { PageGridTile } from "../layout/PageGridTile";
import { HeadingLink } from "../ui/HeadingLink";
import { loadableClass } from "../ui/Loadable";
import { StatusWord } from "../ui/OpenRows";
import { Tooltip } from "../ui/Tooltip";
import { ingestRunStatusTone, jobStatusTone } from "../sync/statusTones";
import styles from "./DashboardActivity.module.css";

const ACTIVITY_PATH = "/panel/activity";

/**
 * The big desktop's activity feed, beside the «Flujos» periods in the rail (gap ②,
 * docs/dashboard-mobile-redesign-plan.md phase 5): the open conditions first, then the latest
 * nightly and hourly runs and the newest deploy, one line each (`activityFeedRows`), from the
 * Activity page's own queries, so the two agree. Resolving stays on that page.
 */
export function DashboardActivityFeed() {
  const { t } = useTranslation();
  const attention = useMessagesAttention();
  const runs = useIngestRunsStatus();
  const jobs = useJobQueue();
  const rows = activityFeedRows(attention.data, runs.data, jobs.data);
  const openCount = attention.data?.open.length ?? 0;
  const loading = attention.isPending || runs.isPending || jobs.isPending;

  return (
    <PageGridTile id="activity-feed" className={styles.feed}>
      <div className={styles.head}>
        <h2>
          <HeadingLink to={ACTIVITY_PATH}>{t("dashboard.activity.title")}</HeadingLink>
        </h2>
        {openCount > 0 ? (
          <span className={styles.openCount}>{t("dashboard.activity.openCount", { count: openCount })}</span>
        ) : null}
      </div>
      {attention.error != null ? (
        <p className="error">{t("common.loadFailed")}</p>
      ) : !loading && rows.length === 0 ? (
        <p className="muted">{t("dashboard.activity.empty")}</p>
      ) : (
        <ul className={loadableClass(loading, styles.rows)}>
          {rows.map((row) => (
            <ActivityFeedLine key={row.key} row={row} />
          ))}
        </ul>
      )}
    </PageGridTile>
  );
}

function ActivityFeedLine({ row }: { row: ActivityFeedRow }) {
  const { t } = useTranslation();
  if (row.kind === "condition") {
    return (
      <li className={styles.row}>
        <Tooltip content={t("dashboard.activity.since", { time: formatWhen(row.since) })}>
          <span className={cn(styles.text, styles.condition)}>{row.title}</span>
        </Tooltip>
      </li>
    );
  }
  const label =
    row.kind === "run" ? t(`importSync.ingest.kinds.${row.poll}`) : t("importSync.jobs.kinds.deploy");
  const status =
    row.kind === "run" ? (
      <StatusWord tone={ingestRunStatusTone(row)}>{t(`importSync.ingest.status.${row.status}`)}</StatusWord>
    ) : (
      <StatusWord tone={jobStatusTone(row)}>{t(`importSync.jobs.status.${row.status}`)}</StatusWord>
    );
  return (
    <li className={styles.row}>
      <Tooltip content={formatWhen(row.at)}>
        <span className={styles.text}>{label}</span>
      </Tooltip>
      {status}
    </li>
  );
}

/**
 * The phone's activity banner: one line while any condition is open (the count and the first
 * titles), the whole line a link to the Activity page with a 44px target; nothing otherwise. It
 * sits atop the page content, under the fixed ticker, and scrolls with the page.
 */
export function DashboardActivityBanner() {
  const { t } = useTranslation();
  const { data } = useMessagesAttention();
  const open = data?.open ?? [];
  if (open.length === 0) return null;
  const titles = open
    .slice(0, 2)
    .map((c) => c.message.title)
    .join(", ");
  return (
    <Link
      to={ACTIVITY_PATH}
      className={styles.banner}
      aria-label={t("dashboard.activity.bannerLabel", { count: open.length, titles })}
    >
      <span className={styles.bannerDot} aria-hidden="true" />
      <span className={styles.bannerText}>{t("dashboard.activity.banner", { count: open.length, titles })}</span>
      <span className={styles.bannerChevron} aria-hidden="true">
        ›
      </span>
    </Link>
  );
}
