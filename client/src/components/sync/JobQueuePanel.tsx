import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import type { TFunction } from "i18next";
import { Button } from "@crfrsr/ui";
import type { JobQueueResponse, JobView, JobWaitView } from "../../types";
import { cn } from "../../cn";
import { DEMO_BUILD } from "../../dashboardPath";
import { useJobActionMutation } from "../../queries/hooks";
import { MessageList } from "../messages/MessageList";
import { jobRowAnchor } from "./jobRowAnchor";
import { loadableClass } from "../ui/Loadable";
import { OpenRow, OpenRows, RowFacts, StatusWord, type StatusTone } from "../ui/OpenRows";
import { formatWhen } from "../../storedInstant";
import styles from "./SyncLogStatusPanel.module.css";

function statusTone(job: JobView): StatusTone {
  if (job.status === "done") return "ok";
  if (job.status === "running" || job.status === "queued") return "active";
  if (job.status === "failed" || job.status === "lost") return "bad";
  return "muted";
}

function kindLabel(t: TFunction, slug: string): string {
  return t(`importSync.jobs.kinds.${slug}`);
}

/** The server says why a job waits; the page only words it. */
function waitingLabel(t: TFunction, w: JobWaitView): string {
  switch (w.code) {
    case "not_before":
      return t("importSync.jobs.waiting.notBefore", { time: formatWhen(w.at) });
    case "resource":
      return t("importSync.jobs.waiting.resource", {
        resource: t(`importSync.jobs.resources.${w.resource}`),
        kind: kindLabel(t, w.held_by.kind_slug),
        id: w.held_by.id,
      });
    case "exclusive":
      return t("importSync.jobs.waiting.exclusive", { kind: kindLabel(t, w.held_by.kind_slug), id: w.held_by.id });
    case "draining":
      return t("importSync.jobs.waiting.draining", { kind: kindLabel(t, w.for_job.kind_slug), id: w.for_job.id });
    case "busy":
      return t("importSync.jobs.waiting.busy", { kind: kindLabel(t, w.held_by.kind_slug), id: w.held_by.id });
  }
}

function detail(t: TFunction, job: JobView): string | null {
  if (job.status === "queued") return job.waiting ? waitingLabel(t, job.waiting) : t("importSync.jobs.waiting.next");
  if (job.status === "running") {
    return t("importSync.jobs.runningDetail", {
      worker: job.worker ?? "—",
      heartbeat: formatWhen(job.heartbeat_at),
      lease: formatWhen(job.lease_expires_at),
    });
  }
  if (job.ingest_run?.failed_steps) return t("importSync.ingest.failedSteps", { n: job.ingest_run.failed_steps });
  return job.error;
}

/** The job a `#job-<id>` hash names, or null. */
function jobFromHash(hash: string): number | null {
  const m = /^#job-(\d+)$/.exec(hash);
  return m ? Number(m[1]) : null;
}

/**
 * The job's state, and beside it, closed, what its messages hold: a condition still open, else how
 * many notifications it raised (the server's counts).
 */
function JobStatus({ job }: { job: JobView }) {
  const { t } = useTranslation();
  let flag: ReactNode = null;
  if (job.open_notification_count > 0) {
    const n = job.open_notification_count;
    flag = <StatusWord tone="bad">{n === 1 ? t("importSync.jobs.openNotificationsOne") : t("importSync.jobs.openNotifications", { count: n })}</StatusWord>;
  } else if (job.notification_count > 0) {
    const n = job.notification_count;
    flag = <StatusWord tone="muted">{n === 1 ? t("importSync.jobs.notificationsOne") : t("importSync.jobs.notifications", { count: n })}</StatusWord>;
  }
  return (
    <>
      <StatusWord tone={statusTone(job)}>{t(`importSync.jobs.status.${job.status}`)}</StatusWord>
      {flag ? <> · {flag}</> : null}
    </>
  );
}

/** The hosted demo runs no queue: its history is generated, so there is nothing to cancel or retry. */
const JOB_ACTIONS_SHOWN = !DEMO_BUILD;

/**
 * The job queue (docs/job-queue-plan.md): the running, waiting and latest finished jobs as one list
 * in arrival order, newest first, with Cancel for a queued job and Retry for a failed or lost run
 * or test gate. One line per job — when,
 * what, its state (and whether its notifications report an open condition), and why it waits or
 * what went wrong — that opens into the rest and the messages the job caused. A `#job-<id>` hash
 * opens that job's row and scrolls to it, again on every navigation to it. Everything shown is the server's: this component only
 * words it.
 */
export function JobQueuePanel({ queue, loading }: { queue: JobQueueResponse | undefined; loading?: boolean }) {
  const { t } = useTranslation();
  const action = useJobActionMutation();
  const [expanded, setExpanded] = useState(false);
  const location = useLocation();
  const target = jobFromHash(location.hash);
  const live = queue ? [...queue.running, ...queue.queued] : [];
  const finished = queue?.recent ?? [];
  // The server says how many finished jobs show before «Show more…».
  const shownFinished = queue?.recent_shown ?? finished.length;
  const hasHidden = finished.length > shownFinished;
  // A linked job folded behind «Show more…» unfolds the list.
  const targetFolded = target != null && finished.slice(shownFinished).some((j) => j.id === target);
  const showAll = expanded || targetFolded;
  // One list in the server's order (arrival, newest first): the status word says what runs or waits.
  const shown = new Map([...live, ...(hasHidden && !showAll ? finished.slice(0, shownFinished) : finished)].map((j) => [j.id, j]));
  const rows = (queue?.order ?? []).flatMap((id) => shown.get(id) ?? []);
  const targetShown = target != null && rows.some((j) => j.id === target);
  // Each navigation to the hash (a link followed again: a new `location.key`) scrolls to the row again.
  useEffect(() => {
    if (target == null || !targetShown) return;
    document.getElementById(jobRowAnchor(target))?.scrollIntoView({ block: "start" });
  }, [target, targetShown, location.key]);
  const pending = (job: JobView, kind: "cancel" | "retry") => action.isPending && action.variables?.id === job.id && action.variables.action === kind;
  const actionFor = (job: JobView) => {
    if (!JOB_ACTIONS_SHOWN) return null;
    if (job.can_cancel) {
      return (
        <Button variant="secondary" size="sm" disabled={action.isPending} onClick={() => action.mutate({ id: job.id, action: "cancel" })}>
          {pending(job, "cancel") ? t("importSync.jobs.cancelPending") : t("importSync.jobs.cancel")}
        </Button>
      );
    }
    if (job.can_retry) {
      return (
        <Button variant="secondary" size="sm" disabled={action.isPending} onClick={() => action.mutate({ id: job.id, action: "retry" })}>
          {pending(job, "retry") ? t("importSync.jobs.retryPending") : t("importSync.jobs.retry")}
        </Button>
      );
    }
    return null;
  };

  return (
    <div className={loadableClass(loading, styles.panel)}>
      <p className={cn("muted", styles.scheduleLine)}>
        {queue
          ? t("importSync.jobs.summary", { running: queue.running.length, queued: queue.queued.length })
          : "—"}
      </p>
      <OpenRows empty={queue && rows.length === 0 ? t("importSync.jobs.empty") : undefined}>
        {rows.map((job) => (
          <OpenRow
            // The linked row mounts again open on each navigation to it (`defaultOpen` applies on
            // mount), so following the link again reopens a row closed since.
            key={job.id === target ? `${job.id}-linked-${location.key}` : job.id}
            anchorId={jobRowAnchor(job.id)}
            defaultOpen={job.id === target}
            // The arrival time, which the list is ordered by; started and finished are in the opened row.
            lead={formatWhen(job.created_at)}
            title={
              <>
                {kindLabel(t, job.kind_slug)} <span className="muted">#{job.id}</span>
                {/* What the worker says it is doing now (the test gate's step). */}
                {job.progress ? <span className="muted"> · {job.progress}</span> : null}
              </>
            }
            status={<JobStatus job={job} />}
            first={detail(t, job) ?? job.reason}
            action={actionFor(job)}
          >
            <RowFacts
              facts={[
                [t("importSync.jobs.factReason"), job.reason],
                [t("importSync.jobs.factEnqueuedBy"), job.enqueued_by],
                [t("importSync.jobs.colDetail"), detail(t, job)],
                [t("importSync.jobs.factResources"), job.resources.map((r) => t(`importSync.jobs.resources.${r}`)).join(", ")],
                [t("importSync.jobs.factWorker"), job.worker],
                [t("importSync.jobs.factProgress"), job.progress],
                [t("importSync.jobs.factCreated"), formatWhen(job.created_at)],
                [t("importSync.jobs.factNotBefore"), job.not_before ? formatWhen(job.not_before) : null],
                [t("importSync.jobs.factStarted"), job.started_at ? formatWhen(job.started_at) : null],
                [t("importSync.jobs.factFinished"), job.finished_at ? formatWhen(job.finished_at) : null],
                [t("importSync.jobs.factError"), job.error],
              ]}
            />
            {job.messages.length > 0 ? (
              <div className={styles.jobMessages}>
                <h4>{t("importSync.jobs.messagesTitle")}</h4>
                <MessageList rows={job.messages} emptyLabel="" />
              </div>
            ) : null}
          </OpenRow>
        ))}
      </OpenRows>
      {hasHidden && !targetFolded ? (
        <Button variant="ghost" onClick={() => setExpanded((e) => !e)}>
          {expanded ? t("importSync.showLess") : t("importSync.showMore")}
        </Button>
      ) : null}
      {action.error ? <p className="error">{action.error.message}</p> : null}
    </div>
  );
}
