import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";
import { ActivityDrawer } from "../../components/activity/ActivityDrawer";
import { ActivityTimeline } from "../../components/activity/ActivityTimeline";
import { activityJobHref, useActivityTarget, useDrawerPresence } from "../../components/activity/activityTarget";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { AutoFixesPanel } from "../../components/messages/AutoFixesPanel";
import { AttentionPanel } from "../../components/messages/AttentionPanel";
import { MessageList } from "../../components/messages/MessageList";
import { IngestCatalogPanel } from "../../components/sync/IngestCatalogPanel";
import { IngestRunsPanel } from "../../components/sync/IngestRunsPanel";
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
import { LoadError } from "../../components/ui/LoadError";

/**
 * Activity (docs/history/activity-timeline-plan.md): what needs attention (open conditions, unread
 * findings), the polls, the timeline of jobs («Now» with the linked rail, «Latest» by day), what the
 * polls run, then everything no job caused (the market sources and the messages of the sync,
 * backups, late documents…). Every line opens one drawer (`?job=` / `?run=`), the only place a run
 * graph shows. Nothing is marked read by opening it.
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
  const { target, open, close } = useActivityTarget();
  const drawer = useDrawerPresence(target);
  const location = useLocation();
  const navigate = useNavigate();
  // An older link to a job's row (`#job-<id>`) opens that job in the drawer.
  useEffect(() => {
    const m = /^#job-(\d+)$/.exec(location.hash);
    if (m) navigate(activityJobHref(Number(m[1])), { replace: true });
  }, [location.hash, navigate]);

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
    return <LoadError error={firstError ?? loadErrors.find(Boolean)} />;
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
        <IngestRunsPanel status={ingestRuns} loading={ingestRunsPending} target={target} onOpen={open} />
      </PageGridTile>

      <PageGridTile id="activity-timeline">
        <h2 className="flow-section-title">{t("activity.timeline.title")}</h2>
        <ActivityTimeline queue={jobQueue} loading={jobQueuePending} target={target} onOpen={open} />
      </PageGridTile>

      <PageGridTile id="ingest-catalog">
        <h2 className="flow-section-title">{t("importSync.catalog.title")}</h2>
        <IngestCatalogPanel catalog={catalog} loading={catalogPending} target={target} onOpen={open} />
      </PageGridTile>

      <PageGridTile id="other-activity">
        <h2 className="flow-section-title">{t("activity.other.title")}</h2>
        <SyncLogStatusPanel status={syncStatus} loading={syncStatusPending} />
        <MessageList rows={other?.messages ?? []} emptyLabel={t("activity.other.empty")} loading={otherPending} />
      </PageGridTile>

      {drawer.shown ? (
        <ActivityDrawer target={drawer.shown} queue={jobQueue} closing={drawer.closing} onClose={close} onClosed={drawer.onClosed} />
      ) : null}
    </>
  );
}
