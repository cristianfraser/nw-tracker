import { IngestRequestError, type SourceSwitchesReport } from "nw-tracker-contracts";

/** The waits between tries; the last one repeats. */
const RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * States the installation's source switches to the server once, when the service starts. `npm start`
 * and a reboot start the service before the server answers, so it tries until the server does: until
 * then a new installation's server reads no site. The switches are read on each try, as the wizard may
 * run meanwhile. A refusal (a server without the route) or a setup file that cannot be read ends it
 * with a log line: the next run's report states them again. Never throws.
 */
export async function reportSwitchesAtStart(deps: {
  read: () => SourceSwitchesReport;
  send: (report: SourceSwitchesReport) => Promise<void>;
  log: (message: string) => void;
  delaysMs?: readonly number[];
}): Promise<void> {
  const delays = deps.delaysMs ?? RETRY_DELAYS_MS;
  const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));
  for (let attempt = 0; ; attempt++) {
    let report: SourceSwitchesReport;
    try {
      report = deps.read();
    } catch (err) {
      deps.log(`source switches not stated: the setup file cannot be read — ${reason(err)}`);
      return;
    }
    try {
      await deps.send(report);
      deps.log("source switches stated to the server");
      return;
    } catch (err) {
      if (err instanceof IngestRequestError && err.httpStatus < 500) {
        deps.log(`source switches refused by the server — ${reason(err)}`);
        return;
      }
      if (attempt === 0) deps.log(`source switches not stated yet, trying until the server answers — ${reason(err)}`);
      await new Promise((resolve) => setTimeout(resolve, delays[Math.min(attempt, delays.length - 1)]));
    }
  }
}
