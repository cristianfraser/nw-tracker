import { useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { TFunction } from "i18next";
import type { ActivityFeedLine } from "../../types";
import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { useActivityFeed, useMessagesAttention } from "../../queries/hooks";
import { formatWhen, formatWhenShort } from "../../storedInstant";
import { nextSeenKeys } from "../../rowArrivalAnimation";
import { useRowArrivalAnimation } from "../../useRowArrivalAnimation";
import { ActivityRailCells, jobRailDot } from "../activity/ActivityRail";
import { ACTIVITY_PATH, activityJobHref } from "../activity/activityTarget";
import { jobKindLabel, jobWaitingShort } from "../activity/jobWords";
import { PageGridTile } from "../layout/PageGridTile";
import { HeadingLink } from "../ui/HeadingLink";
import { loadableClass } from "../ui/Loadable";
import { Tooltip } from "../ui/Tooltip";
import styles from "./DashboardActivity.module.css";

type JobLine = Extract<ActivityFeedLine, { kind: "job" }>;

/** A job line's name: its kind, or a unit run's unit. */
function jobLineLabel(t: TFunction, line: JobLine): string {
  if (line.kind_slug !== "ingest_unit" || !line.subject) return jobKindLabel(t, line.kind_slug);
  return line.unit_unknown ? `${line.subject} (${t("activity.unknownUnit")})` : line.subject;
}

/** A job line's right text and its tone: the step and the count while it runs, the short wait; none once it ended (its time leads the line). */
function jobLineRight(t: TFunction, line: JobLine): { text: string; tone: "run" | "wait" } | null {
  if (line.status === "running") {
    const count = line.step_count ? t("activity.drawer.stepCount", { done: line.step_count.done, total: line.step_count.total }) : null;
    const text = [line.progress, count].filter(Boolean).join(" · ");
    return { text: text || t("importSync.jobs.status.running"), tone: "run" };
  }
  if (line.status === "queued") return { text: jobWaitingShort(t, line.waiting), tone: "wait" };
  return null;
}

/**
 * A line's second column, beside its rail and dot: its time on a small first row — when the job
 * ended, started or arrived, or since when the condition is open (`HH:MM` today, else the weekday or
 * the day) —, then its name and right text.
 */
function LineBody({ at, className, children }: { at: string; className?: string; children: ReactNode }) {
  return (
    <span className={cn(styles.body, className)}>
      <span className={styles.time}>{formatWhenShort(at)}</span>
      <span className={styles.main}>{children}</span>
    </span>
  );
}

/**
 * The desktop's activity feed (both tiers), beside the «Flujos» periods in the rail
 * (docs/history/activity-timeline-plan.md §4): the newest open condition, then what runs, what waits and the
 * latest finished jobs, as many lines as the server builds (`GET /api/activity/feed`) with the
 * linked rail joining jobs that wait for one another. A line opens its job on the Activity page.
 */
export function DashboardActivityFeed() {
  const { t } = useTranslation();
  const feed = useActivityFeed();
  const lines = feed.data?.lines ?? [];
  const lanes = feed.data?.lanes ?? 0;
  const openCount = feed.data?.open_count ?? 0;
  const firstImport = feed.data?.first_import === true;
  const mailFirstRead = feed.data?.mail_first_read ?? null;
  const listRef = useRowArrivalAnimation(useFeedArrivals(lines));

  return (
    <PageGridTile id="activity-feed" className={styles.feed} style={{ "--feed-lanes": lanes } as CSSProperties}>
      <div className={styles.head}>
        <h2>
          <HeadingLink to={ACTIVITY_PATH}>{t("dashboard.activity.title")}</HeadingLink>
        </h2>
        {openCount > 0 ? (
          <span className={styles.openCount}>{t("dashboard.activity.openCount", { count: openCount })}</span>
        ) : null}
      </div>
      {/* A new installation: why every page is still empty, above the run that fills them. */}
      {firstImport ? <p className="muted">{t("dashboard.activity.firstImport")}</p> : null}
      {/* A large mailbox takes several runs: how far its first read is. */}
      {mailFirstRead ? <p className="muted">{t("dashboard.activity.mailFirstRead", mailFirstRead)}</p> : null}
      {/* A refresh that fails (the server restarting during a deploy) keeps the lines on screen. */}
      {feed.error != null && feed.data == null ? (
        <p className="error">{t("common.loadFailed")}</p>
      ) : !feed.isPending && lines.length === 0 ? (
        firstImport ? null : <p className="muted">{t("dashboard.activity.quiet")}</p>
      ) : (
        <ul ref={listRef} className={loadableClass(feed.isPending, styles.rows)}>
          {lines.map((line) => (
            <ActivityFeedLineRow key={feedLineKey(line)} line={line} lanes={lanes} />
          ))}
        </ul>
      )}
    </PageGridTile>
  );
}

function feedLineKey(line: ActivityFeedLine): string {
  return line.kind === "job" ? `j:${line.job_id}` : `c:${line.key}`;
}

/**
 * The lines this feed has never shown, for the render that commits them (the latest movements'
 * rule, `nextSeenKeys`): a job queued, started or finished above the lines on screen comes in and
 * the rest slide down; the first data and a line changing state animate nothing.
 */
function useFeedArrivals(lines: readonly ActivityFeedLine[]): ReadonlySet<string> {
  const [arrival, setArrival] = useState<{ keys: string; seen: ReadonlySet<string> | null; arrived: ReadonlySet<string> }>({
    keys: "",
    seen: null,
    arrived: new Set(),
  });
  const keys = lines.map(feedLineKey).join("\n");
  // Adjusting state while rendering, so the arrivals belong to the render that shows them.
  if (keys !== arrival.keys) {
    const next = nextSeenKeys(arrival.seen, keys === "" ? [] : keys.split("\n"));
    setArrival({ keys, seen: next.seen, arrived: next.arrived });
  }
  return arrival.arrived;
}

function ActivityFeedLineRow({ line, lanes }: { line: ActivityFeedLine; lanes: number }) {
  const { t } = useTranslation();
  if (line.kind === "condition") {
    return (
      <li className={styles.row} data-arrival-key={feedLineKey(line)}>
        <Link to={ACTIVITY_PATH} className={styles.link} data-row-click="">
          <ActivityRailCells rail={line.rail} lanes={lanes} dot="condition" />
          <LineBody at={line.since}>
            <Tooltip content={t("dashboard.activity.since", { time: formatWhen(line.since) })} focusable={false}>
              <span className={cn(styles.text, styles.condition)}>{line.title}</span>
            </Tooltip>
            {line.more > 0 ? <span className={cn(styles.right, styles.bad)}>{t("dashboard.activity.more", { count: line.more })}</span> : null}
          </LineBody>
        </Link>
      </li>
    );
  }
  const right = jobLineRight(t, line);
  const label = jobLineLabel(t, line);
  // A finished job's dot and words are dimmed until the feed is hovered; its rail stays (a bracket
  // joining it to a running job keeps one colour).
  const finished = line.status !== "running" && line.status !== "queued";
  return (
    <li className={styles.row} data-arrival-key={feedLineKey(line)}>
      <Link to={activityJobHref(line.job_id)} className={styles.link} data-row-click="">
        <ActivityRailCells
          rail={line.rail}
          lanes={lanes}
          dot={jobRailDot(line.status, line.failed_steps)}
          dotClassName={finished ? styles.finished : undefined}
        />
        <LineBody at={line.at} className={finished ? styles.finished : undefined}>
          <Tooltip content={[`${label} #${line.job_id}`, right?.text, formatWhen(line.at)].filter(Boolean).join(" · ")} focusable={false}>
            <span className={cn(styles.text, line.status === "queued" && styles.queued)}>
              {label}
              {line.subject && line.kind_slug !== "ingest_unit" ? <span className={styles.subject}>{line.subject}</span> : null}
            </span>
          </Tooltip>
          {right ? <span className={cn(styles.right, styles[right.tone])}>{right.text}</span> : null}
        </LineBody>
      </Link>
    </li>
  );
}

/**
 * The phone's activity banner: one line while any condition is open (the count and the first
 * titles), else while a job runs (the first running job, and how many wait); the whole line a link
 * to the Activity page with a 44px target; nothing when all is quiet. It sits atop the page content,
 * under the fixed ticker, and scrolls with the page.
 */
export function DashboardActivityBanner() {
  const { t } = useTranslation();
  const { data } = useMessagesAttention();
  const feed = useActivityFeed();
  const open = data?.open ?? [];
  if (open.length > 0) {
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
        <span className={styles.bannerChevron} aria-hidden="true" data-arrow="">
          ›
        </span>
      </Link>
    );
  }
  const running = feed.data?.lines.find((l): l is JobLine => l.kind === "job" && l.status === "running");
  const firstImport = feed.data?.first_import === true;
  const mailFirstRead = feed.data?.mail_first_read ? t("dashboard.activity.mailFirstReadShort", feed.data.mail_first_read) : null;
  if (!running) {
    // A new installation between runs: the line says why the pages are empty, or how far the mail's first read is.
    if (!firstImport && !mailFirstRead) return null;
    return (
      <Link to={ACTIVITY_PATH} className={cn(styles.banner, styles.bannerRunning)} data-row-click="">
        <ActivityRailCells rail={[]} lanes={0} dot="queued" />
        <span className={styles.bannerText}>{[firstImport ? t("dashboard.activity.firstImportShort") : null, mailFirstRead].filter(Boolean).join(" · ")}</span>
        <span className={styles.bannerChevron} aria-hidden="true" data-arrow="">
          ›
        </span>
      </Link>
    );
  }
  const queued = feed.data?.queued ?? 0;
  const text = [
    firstImport ? t("dashboard.activity.firstImportShort") : null,
    mailFirstRead,
    t("dashboard.activity.bannerRunning", { kind: jobLineLabel(t, running) }),
    running.progress,
    running.step_count ? t("activity.drawer.stepCount", { done: running.step_count.done, total: running.step_count.total }) : null,
    queued > 0 ? t("dashboard.activity.bannerQueued", { count: queued }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Link to={activityJobHref(running.job_id)} className={cn(styles.banner, styles.bannerRunning)} data-row-click="" aria-label={t("dashboard.activity.bannerRunningLabel", { text })}>
      <ActivityRailCells rail={[]} lanes={0} dot="running" />
      <span className={styles.bannerText}>{text}</span>
      <span className={styles.bannerChevron} aria-hidden="true" data-arrow="">
        ›
      </span>
    </Link>
  );
}
