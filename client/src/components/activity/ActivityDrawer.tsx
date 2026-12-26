import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { JobQueueResponse, JobView } from "../../types";
import { cn } from "../../cn";
import { MessageList } from "../messages/MessageList";
import { verdictStatus } from "../messages/conditionTriage";
import { StatusWord } from "../ui/OpenRows";
import { IngestRunPipelinePane } from "../sync/IngestRunPipelinePane";
import { CloseButton } from "../ui/CloseButton";
import { useModalBehaviour } from "../ui/modalBehaviour";
import type { ActivityTarget } from "./activityTarget";
import { JobActions, JobFacts, JobStatusWords, jobKindLabel } from "./jobWords";
import { JobSteps } from "./JobSteps";
import styles from "./ActivityDrawer.module.css";

function findJob(queue: JobQueueResponse | undefined, id: number): JobView | undefined {
  if (!queue) return undefined;
  return [...queue.running, ...queue.queued, ...queue.recent].find((j) => j.id === id);
}

/**
 * What a triage job did with each condition it took up: the finding's verdict and summary when it
 * stored one (a triage reports through findings, which its messages never show), else its outcome.
 */
function TriageConditions({ conditions }: { conditions: NonNullable<JobView["triage"]> }) {
  const { t } = useTranslation();
  return (
    <section className={styles.messages}>
      <h3>{t("activity.drawer.triage.title")}</h3>
      <ul className={styles.triage}>
        {conditions.map((c) => {
          const status = c.finding ? verdictStatus(c.finding.verdict) : null;
          return (
            <li key={c.key}>
              <code className={styles.triageKey}>{c.key}</code>{" "}
              {status ? (
                <StatusWord tone={status.tone}>{t(status.key)}</StatusWord>
              ) : (
                <StatusWord tone={c.outcome === "failed" ? "bad" : "muted"}>{t(`activity.drawer.triage.outcome.${c.outcome}`)}</StatusWord>
              )}
              {c.finding ? <p className={styles.triageSummary}>{c.finding.summary}</p> : c.detail ? <p className={styles.triageSummary}>{c.detail}</p> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The Activity page's one drawer (docs/history/activity-timeline-plan.md §1): a job (its facts, Cancel or
 * Retry, the run graph of an ingest job, its messages) or an ingest run (its graph, a unit selected).
 * Every line of the page opens it; only one thing shows at a time. Escape or × closes it.
 * A theme whose title bars hold only a caption (`--dialog-title-bar`) draws it as a window: the job's
 * status then leads the body.
 */
export function ActivityDrawer({
  target,
  queue,
  closing,
  onClose,
  onClosed,
}: {
  target: ActivityTarget;
  queue: JobQueueResponse | undefined;
  /** Its target was closed: it slides out, then calls `onClosed`. */
  closing: boolean;
  onClose: () => void;
  onClosed: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLElement>(null);
  const asWindow = useModalBehaviour().titleBar === "caption";
  const key = `${target.kind}:${target.id}`;
  // A new target takes the focus, so the keyboard lands where the content changed.
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, [key]);
  useEffect(() => {
    if (closing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, closing]);
  // Leaving the page with the drawer open hands the room back at once: the next page lays out at its
  // own width, never easing out of this one's. Declared before the effect below, so its cleanup
  // runs first on unmount; a close on the page (`closing`) still eases.
  useEffect(
    () => () => {
      const html = document.documentElement;
      if (!html.hasAttribute("data-activity-drawer")) return;
      html.setAttribute("data-activity-drawer-instant", "");
      html.removeAttribute("data-activity-drawer");
      // The column takes its width without a transition before the flag goes.
      void document.querySelector(".layout-main")?.getBoundingClientRect();
      html.removeAttribute("data-activity-drawer-instant");
    },
    []
  );
  // While open, a wide screen gives the drawer its room (the page column's padding, eased like the
  // slide); it is handed back as the close starts, so the page widens as the drawer leaves.
  useEffect(() => {
    if (closing) return;
    document.documentElement.setAttribute("data-activity-drawer", "");
    return () => document.documentElement.removeAttribute("data-activity-drawer");
  }, [closing]);

  const job = target.kind === "job" ? findJob(queue, target.id) : undefined;
  const title =
    target.kind === "run"
      ? t("activity.drawer.run", { id: target.id })
      : job
        ? `${jobKindLabel(t, job.kind_slug)} #${job.id}`
        : t("activity.drawer.job", { id: target.id });

  const status = job ? (
    <span className={styles.status}>
      <JobStatusWords job={job} />
    </span>
  ) : null;

  return (
    <aside
      ref={ref}
      className={cn(styles.drawer, closing && styles.closing)}
      aria-label={title}
      aria-hidden={closing || undefined}
      tabIndex={-1}
      data-window={asWindow ? "" : undefined}
      onAnimationEnd={(e) => {
        if (closing && e.target === e.currentTarget) onClosed();
      }}
    >
      <header className={styles.head}>
        <h2 className={styles.title}>
          {title}
          {job?.subject ? <span className={styles.subject}>{job.subject}</span> : null}
          {job?.unit_unknown ? <span className={styles.subject}>{t("activity.unknownUnit")}</span> : null}
        </h2>
        {asWindow ? null : status}
        <CloseButton onClick={onClose} ariaLabel={t("common.close")} />
      </header>
      <div className={styles.body}>
        {asWindow ? status : null}
        {target.kind === "run" ? (
          <IngestRunPipelinePane key={key} runId={target.id} unit={target.unit} />
        ) : !queue ? null : !job ? (
          <p className="muted">{t("activity.drawer.jobNotListed")}</p>
        ) : (
          <>
            <div className={styles.actions}>
              <JobActions job={job} />
            </div>
            <JobSteps job={job} />
            <JobFacts job={job} />
            {job.ingest_run ? <IngestRunPipelinePane key={job.ingest_run.id} runId={job.ingest_run.id} runStatus={job.ingest_run.status} /> : null}
            {job.triage && job.triage.length > 0 ? <TriageConditions conditions={job.triage} /> : null}
            <section className={styles.messages}>
              <h3>{t("importSync.jobs.messagesTitle")}</h3>
              <MessageList rows={job.messages} emptyLabel={t("activity.drawer.noMessages")} />
            </section>
          </>
        )}
      </div>
    </aside>
  );
}
