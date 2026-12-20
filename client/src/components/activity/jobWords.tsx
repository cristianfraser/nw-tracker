import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Button } from "@crfrsr/ui";
import type { JobView, JobWaitView } from "../../types";
import { DEMO_BUILD } from "../../dashboardPath";
import { useJobActionMutation } from "../../queries/hooks";
import { formatWhen, formatWhenShort } from "../../storedInstant";
import { RowFacts, StatusWord } from "../ui/OpenRows";
import { jobStatusTone } from "../sync/statusTones";

/** A job kind's name (`deploy_gate` → «Tests»). */
export function jobKindLabel(t: TFunction, slug: string): string {
  return t(`importSync.jobs.kinds.${slug}`);
}

/** The server says why a job waits; the page only words it. */
export function jobWaitingLabel(t: TFunction, w: JobWaitView): string {
  switch (w.code) {
    case "not_before":
      return t("importSync.jobs.waiting.notBefore", { time: formatWhen(w.at) });
    case "resource":
      return t("importSync.jobs.waiting.resource", {
        resource: t(`importSync.jobs.resources.${w.resource}`),
        kind: jobKindLabel(t, w.held_by.kind_slug),
        id: w.held_by.id,
      });
    case "exclusive":
      return t("importSync.jobs.waiting.exclusive", { kind: jobKindLabel(t, w.held_by.kind_slug), id: w.held_by.id });
    case "draining":
      return t("importSync.jobs.waiting.draining", { kind: jobKindLabel(t, w.for_job.kind_slug), id: w.for_job.id });
    case "busy":
      return t("importSync.jobs.waiting.busy", { kind: jobKindLabel(t, w.held_by.kind_slug), id: w.held_by.id });
    case "after":
      return t("importSync.jobs.waiting.after", { kind: jobKindLabel(t, w.job.kind_slug), id: w.job.id });
  }
}

/** The same wait in a narrow column: «after Tests», or the time it may start. Null: it starts next. */
export function jobWaitingShort(t: TFunction, w: JobWaitView | null): string {
  if (!w) return t("importSync.jobs.waitingShort.next");
  if (w.code === "not_before") return formatWhenShort(w.at);
  const other = w.code === "draining" ? w.for_job : w.code === "after" ? w.job : w.held_by;
  return t("importSync.jobs.waitingShort.after", { kind: jobKindLabel(t, other.kind_slug) });
}

/** The line under a job: why it waits, who runs it, or what went wrong. */
export function jobDetailText(t: TFunction, job: JobView): string | null {
  if (job.status === "queued") return job.waiting ? jobWaitingLabel(t, job.waiting) : t("importSync.jobs.waiting.next");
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

/**
 * The job's state, and beside it what its messages hold: a condition still open, else how many
 * notifications it raised (the server's counts).
 */
export function JobStatusWords({ job }: { job: JobView }) {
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
      <StatusWord tone={job.ingest_run?.failed_steps ? "bad" : jobStatusTone(job)}>{t(`importSync.jobs.status.${job.status}`)}</StatusWord>
      {flag ? <> · {flag}</> : null}
    </>
  );
}

/** Everything the queue knows of a job, as facts. */
export function JobFacts({ job }: { job: JobView }) {
  const { t } = useTranslation();
  return (
    <RowFacts
      facts={[
        [t("importSync.jobs.factReason"), job.reason],
        [t("importSync.jobs.factEnqueuedBy"), job.enqueued_by],
        [t("importSync.jobs.colDetail"), jobDetailText(t, job)],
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
  );
}

/** The hosted demo runs no queue: its history is generated, so there is nothing to cancel or retry. */
const JOB_ACTIONS_SHOWN = !DEMO_BUILD;

/** Cancel for a queued job, Retry for a failed or lost run or test gate (the server says which apply). */
export function JobActions({ job }: { job: JobView }) {
  const { t } = useTranslation();
  const action = useJobActionMutation();
  if (!JOB_ACTIONS_SHOWN || (!job.can_cancel && !job.can_retry)) return null;
  const kind = job.can_cancel ? "cancel" : "retry";
  const pending = action.isPending && action.variables?.id === job.id;
  return (
    <>
      <Button variant="secondary" size="sm" disabled={action.isPending} onClick={() => action.mutate({ id: job.id, action: kind })}>
        {kind === "cancel"
          ? pending
            ? t("importSync.jobs.cancelPending")
            : t("importSync.jobs.cancel")
          : pending
            ? t("importSync.jobs.retryPending")
            : t("importSync.jobs.retry")}
      </Button>
      {action.error ? <p className="error">{action.error.message}</p> : null}
    </>
  );
}
