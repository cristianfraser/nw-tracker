import { DAILY_POLL_UNITS, HOURLY_POLL_UNITS, MAIL_POLL_UNITS, type IngestPollKind, type RunUnitDescription } from "nw-tracker-contracts";
import type {
  IngestCatalogOccurrence,
  IngestCatalogResponse,
  IngestCatalogStep,
  IngestCatalogUnit,
} from "nw-tracker-contracts/dto/sync";
import type { DailyRunStep } from "./dailyRunLog.js";
import { listRecordedIngestRuns, listRecordedUnitRuns, type IngestRunRow } from "./ingestRuns.js";

/**
 * The Activity page's catalog of what the polls run (docs/ingest-diagnostics-plan.md, part 4): every
 * unit of both polls from the contracts' unit tables, with its steps as the stored runs named them
 * and, for each, the latest run and the latest pass. Read-only: it reads `ingest_runs`, nothing else.
 */

const POLLS = [
  { kind: "nightly", units: DAILY_POLL_UNITS },
  { kind: "hourly", units: HOURLY_POLL_UNITS },
  { kind: "mail", units: MAIL_POLL_UNITS },
] as const;

/** How many recorded runs of a poll the catalog looks back over. */
export const CATALOG_RUN_LOOKBACK = 200;

/** A poll's recorded runs and the unit runs of its units, newest first: a unit run by hand is the latest word on its unit. */
export function catalogRuns(poll: IngestPollKind): IngestRunRow[] {
  return [...listRecordedIngestRuns(poll, CATALOG_RUN_LOOKBACK), ...listRecordedUnitRuns(poll, CATALOG_RUN_LOOKBACK)].sort(
    (a, b) => (b.recorded_at ?? "").localeCompare(a.recorded_at ?? "") || b.id - a.id
  );
}

function occurrence(row: IngestRunRow, steps: readonly DailyRunStep[]): IngestCatalogOccurrence {
  const measured = steps.filter((s) => s.seconds != null);
  return {
    run_id: row.id,
    at: row.finished_at ?? row.started_at ?? row.slot_at,
    ok: steps.every((s) => s.ok),
    seconds: measured.length ? Math.round(measured.reduce((n, s) => n + (s.seconds ?? 0), 0)) : null,
  };
}

/**
 * `rows` newest first, each a recorded poll run of its own kind. A unit counts in a run that
 * reported steps naming it (a unit its gates left out entirely, or one that never started, has none).
 */
export function buildIngestCatalog(rowsByKind: Record<IngestPollKind, readonly IngestRunRow[]>): IngestCatalogResponse {
  return {
    polls: POLLS.map(({ kind, units }) => {
      const table = units as Record<string, RunUnitDescription>;
      const out: IngestCatalogUnit[] = Object.entries(table).map(([id, d]) => ({
        id,
        label: d.label,
        stage: d.stage,
        after: [...d.after],
        last: null,
        last_ok: null,
        steps: [],
      }));
      const byId = new Map(out.map((u) => [u.id, u]));
      for (const row of rowsByKind[kind]) {
        if (row.steps_json == null) continue;
        // json-ok: steps_json is the run report's steps, stored by completeIngestRun (ingestRuns.ts)
        const steps = JSON.parse(row.steps_json) as DailyRunStep[];
        const perUnit = new Map<string, DailyRunStep[]>();
        for (const s of steps) {
          if (s.unit === undefined) continue;
          const list = perUnit.get(s.unit) ?? [];
          list.push(s);
          perUnit.set(s.unit, list);
        }
        for (const [unitId, unitSteps] of perUnit) {
          const unit = byId.get(unitId);
          if (!unit) continue; // a unit retired from the table: the catalog lists what the polls declare today
          const occ = occurrence(row, unitSteps);
          unit.last ??= occ;
          if (occ.ok) unit.last_ok ??= occ;
          for (const s of unitSteps) {
            let entry: IngestCatalogStep | undefined = unit.steps.find((x) => x.label === s.label);
            if (!entry) {
              entry = { label: s.label, last: null, last_ok: null };
              unit.steps.push(entry);
            }
            const stepOcc = occurrence(row, [s]);
            entry.last ??= stepOcc;
            if (stepOcc.ok) entry.last_ok ??= stepOcc;
          }
        }
      }
      return { kind, units: out };
    }),
  };
}
