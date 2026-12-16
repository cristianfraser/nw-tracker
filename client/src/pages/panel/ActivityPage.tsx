import { useTranslation } from "react-i18next";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { AutoFixesPanel } from "../../components/messages/AutoFixesPanel";
import { AttentionPanel } from "../../components/messages/AttentionPanel";
import { MessageList } from "../../components/messages/MessageList";
import { IngestCatalogPanel } from "../../components/sync/IngestCatalogPanel";
import { IngestRunsPanel } from "../../components/sync/IngestRunsPanel";
import { JobQueuePanel } from "../../components/sync/JobQueuePanel";
import { SyncLogStatusPanel } from "../../components/sync/SyncLogStatusPanel";
import {
  useConditionAutoFixes,
  useIngestCatalog,
  useIngestRunsStatus,
  useJobQueue,
  useMessagesAttention,
  useSyncStatus,
  useUnattachedMessages,
} from "../../queries/hooks";
import { queryLoadError } from "../../queries/pageShapeReady";

/**
 * Activity: what needs attention (open conditions, unread findings), the ingest runs and the job
 * queue with each job's messages, then everything no job caused (the market sources and the
 * messages of the sync, backups, late documents…). Nothing is marked read by opening it.
 */
export function ActivityPage() {
  const { t } = useTranslation();
  const { data: attention, error: attentionError, isPending: attentionPending } = useMessagesAttention();
  const { data: autoFixes, error: autoFixesError, isPending: autoFixesPending } = useConditionAutoFixes();
  const { data: other, error: otherError, isPending: otherPending } = useUnattachedMessages();
  const {
    data: syncStatus,
    error: syncStatusError,
    isPending: syncStatusPending,
  } = useSyncStatus();
  const {
    data: ingestRuns,
    error: ingestRunsError,
    isPending: ingestRunsPending,
  } = useIngestRunsStatus();
  const { data: catalog, error: catalogError, isPending: catalogPending } = useIngestCatalog();
  const { data: jobQueue, error: jobQueueError, isPending: jobQueuePending } = useJobQueue();

  // A failed background refetch (these poll) keeps the data on screen (`queryLoadError`).
  const loadErrors = [
    queryLoadError({ data: attention, error: attentionError }),
    queryLoadError({ data: autoFixes, error: autoFixesError }),
    queryLoadError({ data: other, error: otherError }),
    queryLoadError({ data: syncStatus, error: syncStatusError }),
    queryLoadError({ data: ingestRuns, error: ingestRunsError }),
    queryLoadError({ data: catalog, error: catalogError }),
    queryLoadError({ data: jobQueue, error: jobQueueError }),
  ];
  const firstError = loadErrors.find((e) => e instanceof Error);
  const err = firstError instanceof Error ? firstError.message : loadErrors.some(Boolean) ? t("common.loadFailed") : null;

  if (err) {
    return <p className="error">{err}</p>;
  }

  const listedJobIds = new Set(
    jobQueue ? [...jobQueue.running, ...jobQueue.queued, ...jobQueue.recent].map((j) => j.id) : []
  );

  return (
    <>
      <PageGridTile id="attention">
        <h2 className="flow-section-title">{t("activity.attention.title")}</h2>
        <AttentionPanel attention={attention} listedJobIds={listedJobIds} loading={attentionPending} />
      </PageGridTile>

      {autoFixes && (autoFixes.fixes.length > 0 || autoFixes.patterns.some((p) => p.mode === "auto" || p.eligible)) ? (
        <PageGridTile id="auto-fixes">
          <AutoFixesPanel data={autoFixes} loading={autoFixesPending} />
        </PageGridTile>
      ) : null}

      <PageGridTile id="ingest-runs">
        <h2 className="flow-section-title">{t("importSync.ingestRunsTitle")}</h2>
        <IngestRunsPanel status={ingestRuns} loading={ingestRunsPending} />
        <h3>{t("importSync.jobs.title")}</h3>
        <JobQueuePanel queue={jobQueue} loading={jobQueuePending} />
      </PageGridTile>

      <PageGridTile id="ingest-catalog">
        <h2 className="flow-section-title">{t("importSync.catalog.title")}</h2>
        <IngestCatalogPanel catalog={catalog} loading={catalogPending} />
      </PageGridTile>

      <PageGridTile id="other-activity">
        <h2 className="flow-section-title">{t("activity.other.title")}</h2>
        <SyncLogStatusPanel status={syncStatus} loading={syncStatusPending} />
        <MessageList rows={other?.messages ?? []} emptyLabel={t("activity.other.empty")} loading={otherPending} />
      </PageGridTile>
    </>
  );
}
