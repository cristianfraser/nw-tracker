import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { IngestCatalogOccurrence, IngestCatalogResponse, IngestCatalogUnit } from "../../types";
import { OpenRow, OpenRows, RowFacts, StatusWord } from "../ui/OpenRows";
import { formatWhen } from "../../storedInstant";
import { formatDuration } from "./IngestRunPipelinePane";

function occurrenceText(t: TFunction, o: IngestCatalogOccurrence | null): string {
  if (!o) return t("importSync.catalog.never");
  const took = formatDuration(t, o.seconds);
  return `${formatWhen(o.at)}${took ? ` · ${took}` : ""} · #${o.run_id}`;
}

/** The server decides every figure; the panel words them. Labels are the units' stored English, as in the pipeline pane. */
function UnitRow({ unit, labels }: { unit: IngestCatalogUnit; labels: Map<string, string> }) {
  const { t } = useTranslation();
  return (
    <OpenRow
      lead={unit.last ? formatWhen(unit.last.at) : "—"}
      title={unit.label}
      status={
        unit.last ? (
          <StatusWord tone={unit.last.ok ? "ok" : "bad"}>{t(unit.last.ok ? "importSync.catalog.ok" : "importSync.catalog.failed")}</StatusWord>
        ) : (
          <StatusWord tone="muted">{t("importSync.catalog.never")}</StatusWord>
        )
      }
      first={t(`importSync.pipeline.stages.${unit.stage}`)}
    >
      <RowFacts
        facts={[
          [t("importSync.catalog.lastRun"), occurrenceText(t, unit.last)],
          [t("importSync.catalog.lastOk"), occurrenceText(t, unit.last_ok)],
          [t("importSync.catalog.waitsFor"), unit.after.map((id) => labels.get(id) ?? id).join(", ")],
        ]}
      />
      {unit.steps.length === 0 ? (
        <p className="muted">{t("importSync.catalog.noSteps")}</p>
      ) : (
        <RowFacts
          facts={unit.steps.map((s) => [
            s.label,
            `${s.last ? (s.last.ok ? t("importSync.catalog.ok") : t("importSync.catalog.failed")) : t("importSync.catalog.never")} · ${occurrenceText(t, s.last)}`,
          ])}
        />
      )}
    </OpenRow>
  );
}

/** Both polls' units, each opening into its steps with the latest run and latest pass. */
export function IngestCatalogPanel({ catalog, loading }: { catalog: IngestCatalogResponse | undefined; loading?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      {(catalog?.polls ?? []).map((poll) => {
        const labels = new Map(poll.units.map((u) => [u.id, u.label]));
        return (
          <div key={poll.kind}>
            <h4>{t(`importSync.ingest.kinds.${poll.kind}`)}</h4>
            <OpenRows loading={loading}>
              {poll.units.map((u) => (
                <UnitRow key={u.id} unit={u} labels={labels} />
              ))}
            </OpenRows>
          </div>
        );
      })}
    </>
  );
}
