import type { CSSProperties } from "react";
import type { ActivityRail as Rail, JobStatus } from "../../types";
import { cn } from "../../cn";
import styles from "./ActivityRail.module.css";

/** A line's status dot: a job by its state (a finished ingest job with failed steps as failed), or an open condition. */
export type RailDot = "running" | "queued" | "ok" | "failed" | "never" | "condition";

/** The dot of a job line. */
export function jobRailDot(status: JobStatus, failedSteps: number | null): RailDot {
  if (status === "running") return "running";
  if (status === "queued") return "queued";
  if (status === "failed" || status === "lost") return "failed";
  if (status === "done") return failedSteps ? "failed" : "ok";
  return "never";
}

/**
 * The left edge of an activity line (docs/history/activity-timeline-plan.md §3): the lanes of the linked
 * rail, then the status dot. Each lane is 5px: a bracket's stroke, and on its start, end and members
 * an arm out to the dot. The server decides every cell (`ActivityRail`); this only draws them.
 */
export function ActivityRailCells({ rail, lanes, dot, dotClassName }: { rail: Rail; lanes: number; dot: RailDot; dotClassName?: string }) {
  return (
    <span className={styles.edge} aria-hidden="true">
      {lanes > 0 ? (
        <span className={styles.lanes} style={{ "--lanes": lanes } as CSSProperties}>
          {Array.from({ length: lanes }, (_, i) => {
            const cell = rail[i] ?? null;
            return (
              <span
                key={i}
                className={cn(styles.lane, cell && styles[cell.shape], cell && styles[cell.tone])}
                // The arm crosses the lanes to its right and the gap to the dot.
                style={{ "--after": lanes - 1 - i } as CSSProperties}
              />
            );
          })}
        </span>
      ) : null}
      <span className={cn(styles.dotCell, dotClassName)}>
        <span className={cn(styles.dot, styles[dot])} />
      </span>
    </span>
  );
}
