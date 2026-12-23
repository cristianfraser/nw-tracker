import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { IngestCatalogResponse, IngestCatalogUnit, IngestPollKind } from "../../types";
import { DEMO_BUILD } from "../../dashboardPath";
import { useIngestRunsStatus, useStartIngestUnitRunMutation } from "../../queries/hooks";
import { OpenRow, OpenRows, StatusWord } from "../ui/OpenRows";
import { sameTarget, type ActivityTarget } from "../activity/activityTarget";
import { formatWhen } from "../../storedInstant";

/** The server decides every figure; the panel words them. Labels are the units' stored English, as in the pipeline pane. */
function UnitRow({
  poll,
  unit,
  canRun,
  target,
  onOpen,
}: {
  poll: IngestPollKind;
  unit: IngestCatalogUnit;
  canRun: boolean;
  target: ActivityTarget | null;
  onOpen: (target: ActivityTarget) => void;
}) {
  const { t } = useTranslation();
  const run = useStartIngestUnitRunMutation();
  // The «queued» note is about the run just asked for: it goes once the unit has a newer result.
  const lastRunId = unit.last?.run_id ?? null;
  const { reset } = run;
  useEffect(() => {
    reset();
  }, [lastRunId, reset]);
  return (
    <OpenRow
      copy={null}
      // The unit's last run opens in the page's drawer, the unit selected in its graph (its steps under it).
      onSelect={lastRunId != null ? () => onOpen({ kind: "run", id: lastRunId, unit: unit.id }) : undefined}
      selected={lastRunId != null && sameTarget(target, { kind: "run", id: lastRunId, unit: unit.id })}
      lead={unit.last ? formatWhen(unit.last.at) : "—"}
      title={unit.label}
      status={
        unit.last ? (
          <StatusWord tone={unit.last.ok ? "ok" : "bad"}>{t(unit.last.ok ? "importSync.catalog.ok" : "importSync.catalog.failed")}</StatusWord>
        ) : (
          <StatusWord tone="muted">{t("importSync.catalog.never")}</StatusWord>
        )
      }
      // The run just asked for says how it went in place of the stage, until the unit has a newer result.
      first={
        run.error ? (
          <span className="error">{run.error.message}</span>
        ) : run.isSuccess ? (
          t(run.data.coalesced ? "importSync.catalog.runCoalesced" : "importSync.catalog.runQueued")
        ) : (
          t(`importSync.pipeline.stages.${unit.stage}`)
        )
      }
      action={
        DEMO_BUILD ? null : (
          <Button variant="secondary" size="sm" disabled={!canRun || run.isPending} onClick={() => run.mutate({ poll, unit: unit.id })}>
            {run.isPending ? t("importSync.catalog.runPending") : t("importSync.catalog.run")}
          </Button>
        )
      }
    />
  );
}

/** Both polls' units, each opening its last run in the page's drawer with the unit selected. */
export function IngestCatalogPanel({
  catalog,
  loading,
  target,
  onOpen,
}: {
  catalog: IngestCatalogResponse | undefined;
  loading?: boolean;
  target: ActivityTarget | null;
  onOpen: (target: ActivityTarget) => void;
}) {
  const { t } = useTranslation();
  const { data: status } = useIngestRunsStatus();
  const canRun = status?.scheduler_enabled === true;
  return (
    <>
      {(catalog?.polls ?? []).map((poll) => {
        return (
          <div key={poll.kind}>
            <h4>{t(`importSync.ingest.kinds.${poll.kind}`)}</h4>
            <OpenRows loading={loading}>
              {poll.units.map((u) => (
                <UnitRow key={u.id} poll={poll.kind} unit={u} canRun={canRun} target={target} onOpen={onOpen} />
              ))}
            </OpenRows>
          </div>
        );
      })}
    </>
  );
}
