import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { ActivityRail, JobQueueResponse, JobView } from "../../types";
import { cn } from "../../cn";
import { formatWeekdayShort } from "../../formatDateLabel";
import { formatWhen, formatWhenTime } from "../../storedInstant";
import { loadableClass } from "../ui/Loadable";
import { ActivityRailCells, jobRailDot } from "./ActivityRail";
import { sameTarget, type ActivityTarget } from "./activityTarget";
import { JobStatusWords, jobDetailText, jobKindLabel } from "./jobWords";
import styles from "./ActivityTimeline.module.css";

/** When a line happened: a running job when it started, a queued one when it arrived, a finished one when it ended. */
function lineAt(job: JobView): string | null {
  return job.finished_at ?? job.started_at ?? job.created_at;
}

function TimelineLine({
  job,
  rail,
  lanes,
  time,
  selected,
  onOpen,
}: {
  job: JobView;
  rail: ActivityRail;
  lanes: number;
  time: string;
  selected: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const detail = jobDetailText(t, job) ?? job.reason;
  return (
    <li className={cn(styles.line, selected && styles.selected)}>
      <button type="button" className={styles.button} data-row-click="" onClick={onOpen} aria-current={selected ? "true" : undefined}>
        <ActivityRailCells rail={rail} lanes={lanes} dot={jobRailDot(job.status, job.ingest_run?.failed_steps ?? null)} />
        <span className={styles.time}>{time}</span>
        <span className={styles.title}>
          <span className={styles.kind}>{jobKindLabel(t, job.kind_slug)}</span>
          {job.subject ? <span className={styles.subject}>{job.subject}</span> : null}
          {job.unit_unknown ? <span className={styles.subject}>{t("activity.unknownUnit")}</span> : null}
          <span className={styles.id}>#{job.id}</span>
          {job.progress ? <span className={styles.progress}>· {job.progress}</span> : null}
          {job.status === "running" && job.step_count ? (
            <span className={styles.stepCount}>
              {t("activity.drawer.stepCount", { done: job.step_count.done, total: job.step_count.total })}
            </span>
          ) : null}
        </span>
        <span className={styles.status}>
          <JobStatusWords job={job} />
        </span>
        <span className={styles.detail}>{detail}</span>
        <span className={styles.chevron} data-arrow="" aria-hidden="true">
          ›
        </span>
      </button>
    </li>
  );
}

/**
 * The Activity page's timeline (docs/history/activity-timeline-plan.md §2): «Now» — what runs, then what
 * waits and why, dependent jobs joined on the linked rail — and «Latest», the finished jobs by day.
 * Every line opens its job in the page's drawer. The server orders, groups and links the lines; the
 * timeline only draws them.
 */
export function ActivityTimeline({
  queue,
  loading,
  target,
  onOpen,
}: {
  queue: JobQueueResponse | undefined;
  loading?: boolean;
  target: ActivityTarget | null;
  onOpen: (target: ActivityTarget) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const byId = new Map(queue ? [...queue.running, ...queue.queued, ...queue.recent].map((j) => [j.id, j]) : []);
  const now = (queue?.now ?? []).flatMap((id) => byId.get(id) ?? []);
  const lanes = queue?.now_rail.lanes ?? 0;
  // «Show more…» folds the finished jobs past the server's count, across the day groups in order.
  const shown = expanded ? Infinity : (queue?.recent_shown ?? 0);
  // Each day keeps what the days before it left of the count (the job's place across all days).
  const days = (queue?.recent_days ?? []).flatMap((d, i, all) => {
    const before = all.slice(0, i).reduce((n, prev) => n + prev.ids.length, 0);
    const ids = d.ids.slice(0, Math.max(0, shown - before));
    return ids.length ? [{ day: d.day, jobs: ids.flatMap((id) => byId.get(id) ?? []) }] : [];
  });
  const hasHidden = (queue?.recent.length ?? 0) > (queue?.recent_shown ?? 0);
  const today = formatWhen(new Date().toISOString()).split(" ")[0];
  const open = (job: JobView) => onOpen({ kind: "job", id: job.id });

  return (
    <div className={loadableClass(loading, styles.timeline)}>
      <h3 className={styles.part}>
        {t("activity.timeline.now")}
        <small>{queue ? t("importSync.jobs.summary", { running: queue.running.length, queued: queue.queued.length }) : null}</small>
      </h3>
      {now.length === 0 ? (
        <p className={cn("muted", styles.empty)}>{t("activity.timeline.nothingNow")}</p>
      ) : (
        <ul data-select-list="" className={styles.lines}>
          {now.map((job) => (
            <TimelineLine
              key={job.id}
              job={job}
              rail={queue?.now_rail.rails[job.id] ?? []}
              lanes={lanes}
              time={formatWhenTime(lineAt(job))}
              selected={sameTarget(target, { kind: "job", id: job.id })}
              onOpen={() => open(job)}
            />
          ))}
        </ul>
      )}
      <h3 className={styles.part}>{t("activity.timeline.latest")}</h3>
      {days.length === 0 ? (
        <p className={cn("muted", styles.empty)}>{t("importSync.jobs.empty")}</p>
      ) : (
        days.map((d) => (
          <section key={d.day}>
            <h4 className={styles.day}>
              {d.day === today ? t("activity.timeline.today") : formatWeekdayShort(d.day)} · {d.day}
            </h4>
            <ul data-select-list="" className={styles.lines}>
              {d.jobs.map((job) => (
                <TimelineLine
                  key={job.id}
                  job={job}
                  rail={queue?.recent_rail.rails[job.id] ?? []}
                  lanes={lanes}
                  time={formatWhenTime(lineAt(job))}
                  selected={sameTarget(target, { kind: "job", id: job.id })}
                  onOpen={() => open(job)}
                />
              ))}
            </ul>
          </section>
        ))
      )}
      {hasHidden ? (
        <Button variant="ghost" onClick={() => setExpanded((e) => !e)}>
          {expanded ? t("importSync.showLess") : t("importSync.showMore")}
        </Button>
      ) : null}
    </div>
  );
}
