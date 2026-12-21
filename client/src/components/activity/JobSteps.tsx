import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { JobView } from "../../types";
import { formatDuration } from "../sync/IngestRunPipelinePane";
import { stepProgressPercent } from "./stepProgress";
import styles from "./JobSteps.module.css";

type JobStep = NonNullable<JobView["steps"]>[number];

/**
 * Seconds the running step has run, ticking between polls. It is the server's figure plus the time
 * since the answer arrived, so the two clocks need not agree; the earliest start seen wins, so a
 * slow answer never turns the count back.
 */
function useElapsedSeconds(served: number): number {
  const [startMs, setStartMs] = useState(() => Date.now() - served * 1000);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const start = Date.now() - served * 1000;
    setStartMs((prev) => Math.min(prev, start));
  }, [served]);
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return Math.max(0, (nowMs - startMs) / 1000);
}

/** The running step's time so far, of its usual time when known, and the bar along its row. */
function RunningTime({ elapsed, usual }: { elapsed: number; usual: number | null }) {
  const { t } = useTranslation();
  const seconds = useElapsedSeconds(elapsed);
  const soFar = formatDuration(t, Math.floor(seconds));
  if (usual == null) return <>{soFar}</>;
  return (
    <>
      {t("activity.drawer.elapsedOfUsual", { elapsed: soFar, usual: formatDuration(t, usual) })}
      <span className={styles.bar} style={{ width: `${stepProgressPercent(seconds, usual)}%` }} aria-hidden="true" />
    </>
  );
}

function StepTime({ step }: { step: JobStep }) {
  const { t } = useTranslation();
  if (step.state === "passed") return <>{formatDuration(t, step.seconds)}</>;
  if (step.elapsed_seconds != null) return <RunningTime elapsed={step.elapsed_seconds} usual={step.usual_seconds} />;
  return <>{t(`activity.drawer.stepState.${step.state}`)}</>;
}

/**
 * A job's checklist (the test gate's checks, the deploy's steps), as its worker last reported them:
 * passed with its time, the one running with its time so far, failed, stopped (the job ended while
 * it ran) or still to come. The step names are the worker's own (the scripts' English labels, like
 * the poll units').
 */
export function JobSteps({ job }: { job: JobView }) {
  const { t } = useTranslation();
  if (!job.steps || !job.step_count) return null;
  return (
    <section className={styles.steps}>
      <h3>
        {t("activity.drawer.steps")}
        <small>{t("activity.drawer.stepCount", { done: job.step_count.done, total: job.step_count.total })}</small>
      </h3>
      <ol>
        {job.steps.map((step) => (
          <li key={`${job.id}:${step.name}`} className={styles[step.state]}>
            <span className={styles.mark} aria-hidden="true" />
            <span className={styles.name}>{step.name}</span>
            <span className={styles.state}>
              <StepTime step={step} />
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
