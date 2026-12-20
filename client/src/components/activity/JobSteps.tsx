import { useTranslation } from "react-i18next";
import type { JobView } from "../../types";
import { formatDuration } from "../sync/IngestRunPipelinePane";
import styles from "./JobSteps.module.css";

/**
 * A job's checklist (the test gate's checks, the deploy's steps), as its worker last reported them:
 * passed with its time, the one running, failed, stopped (the job ended while it ran) or still to
 * come. The step names are the worker's own (the scripts' English labels, like the poll units').
 */
export function JobSteps({ job }: { job: JobView }) {
  const { t } = useTranslation();
  if (!job.steps || !job.step_count) return null;
  return (
    <section className={styles.steps}>
      <h3>
        {t("activity.drawer.steps")}
        <small>{t("activity.drawer.stepCount", { passed: job.step_count.passed, total: job.step_count.total })}</small>
      </h3>
      <ol>
        {job.steps.map((step) => (
          <li key={step.name} className={styles[step.state]}>
            <span className={styles.mark} aria-hidden="true" />
            <span className={styles.name}>{step.name}</span>
            <span className={styles.state}>
              {step.state === "passed" ? formatDuration(t, step.seconds) : t(`activity.drawer.stepState.${step.state}`)}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
