import type { IngestRunCompletion } from "nw-tracker-contracts";

/** The steps whose last run failed: for how many polls in a row, with which failure code, and whether the last poll ran it. */
export type FailedSteps = ReadonlyMap<string, { polls: number; code: string; inLastPoll: boolean }>;

type StepOutcome = Pick<NonNullable<IngestRunCompletion["steps"]>[number], "label" | "ok" | "timed_out" | "failure_class">;

function failureCode(s: StepOutcome): string {
  if (s.failure_class) return `${s.failure_class.class}:${s.failure_class.kind}`;
  return s.timed_out ? "timed_out" : "unclassified";
}

/** A step's last run stands: one that failed and that no later poll ran again (a gate left it out) still imported nothing. */
export function failedSteps(before: FailedSteps, steps: readonly StepOutcome[]): FailedSteps {
  const failed = new Map([...before].map(([label, f]) => [label, { ...f, inLastPoll: false }]));
  // A poll may run one step twice: its last run stands.
  for (const [label, s] of new Map(steps.map((s) => [s.label, s]))) {
    if (s.ok) failed.delete(label);
    else failed.set(label, { polls: (before.get(label)?.polls ?? 0) + 1, code: failureCode(s), inLastPoll: true });
  }
  return failed;
}

export function failedStepProblems(failed: FailedSteps): string[] {
  return [...failed].map(([label, f]) => `${label} ${f.inLastPoll ? "still failed in the last poll" : "failed, and no later poll ran it again"} (${f.code}, ${f.polls} poll(s) in a row)`);
}
