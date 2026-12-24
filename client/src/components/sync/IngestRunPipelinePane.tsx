import { useChartTheme } from "../../chartTheme";
import { RowCopyLine } from "../ui/RowCopyLine";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type {
  IngestRunPipelineAnnotation,
  IngestRunPipelineResponse,
  IngestRunPipelineSkip,
  IngestRunPipelineStep,
  IngestRunPipelineUnit,
  IngestRunPipelineUnitStatus,
} from "../../types";
import { cn } from "../../cn";
import { formatGroupedDecimal } from "../../format";
import { useIngestRunPipeline } from "../../queries/hooks";
import { queryLoadError, queryShowsLoading } from "../../queries/pageShapeReady";
import { formatWhen } from "../../storedInstant";
import { loadableClass } from "../ui/Loadable";
import type { SmallPixelArtName } from "../icons/smallPixelArt";
import { PixelArtIcon } from "../icons/themedIcon";
import { useIconSet } from "../ui/iconSet";
import { Tooltip } from "../ui/Tooltip";
import styles from "./IngestRunPipelinePane.module.css";

/**
 * One ingest run as a CI pipeline (docs/mockups/run-pipeline, R2a), in a pane under its row: a bar
 * with its counts and why it ran, the annotations (what failed and why, one line each), the graph
 * of its jobs (the poll's units) by stage with the waits between them, and the selected job's
 * steps under it. Narrow, the graph gives way to the same jobs as a list by stage. A run in flight
 * is the same graph from the shape the ingest service sent at its start, with live progress: a job
 * not started is pending, one started and not settled is running (its running step on the box, the
 * steps that ended listed under it), one that settled shows its outcome as in a finished run.
 * The server lays the run out (`GET /api/import-sync/ingest-runs/:id/pipeline`); the pane only picks.
 */

type IconStatus = IngestRunPipelineUnitStatus | "notice";

const ICON_PATH: Record<IconStatus, ReactNode> = {
  ok: <path d="M5.2 8.3l1.9 1.9 3.8-4" />,
  quiet: <path d="M5.2 8.3l1.9 1.9 3.8-4" />,
  failed: <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />,
  timed_out: <path d="M8 4.8V8l2.1 1.4" />,
  idle: <path d="M4.4 11.6l7.2-7.2" />,
  skipped: <path d="M5.3 5.6L7.7 8l-2.4 2.4M8.5 5.6L10.9 8l-2.4 2.4" />,
  blocked: null,
  pending: <path d="M5.3 8h.01M8 8h.01M10.7 8h.01" strokeWidth="1.9" />,
  running: null,
  notice: (
    <>
      <path d="M8 7.2v3.6" />
      <circle cx="8" cy="5.1" r=".6" fill="currentColor" stroke="none" />
    </>
  ),
};

/** The `--icon-set: pixel` drawing of each status; a run in flight is a still hourglass. */
const PIXEL_STATUS: Record<IconStatus, SmallPixelArtName> = {
  ok: "statusOk",
  quiet: "statusQuiet",
  failed: "statusFailed",
  timed_out: "statusTimedOut",
  idle: "statusIdle",
  skipped: "statusSkipped",
  blocked: "statusBlocked",
  pending: "statusPending",
  running: "statusRunning",
  notice: "statusNotice",
};

function StatusIcon({ status }: { status: IconStatus }) {
  if (useIconSet() === "pixel") return <PixelArtIcon name={PIXEL_STATUS[status]} className={styles.icon} />;
  return (
    <svg
      className={cn(styles.icon, styles[`icon_${status}`])}
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {status === "running" ? (
        <path d="M8 1.4a6.6 6.6 0 1 1-6.6 6.6" />
      ) : (
        <circle cx="8" cy="8" r="6.6" strokeDasharray={status === "blocked" ? "2.2 2" : undefined} />
      )}
      {ICON_PATH[status]}
    </svg>
  );
}

function stepStatus(s: IngestRunPipelineStep): IngestRunPipelineUnitStatus {
  if (s.ok) return s.found === 0 && s.notices.length === 0 ? "quiet" : "ok";
  return s.timed_out ? "timed_out" : "failed";
}

/** A job's time is shown once it settled having run steps: a running job's ended steps are not its duration. */
function unitShowsDuration(unit: IngestRunPipelineUnit): boolean {
  return unit.status !== "blocked" && unit.status !== "skipped" && unit.status !== "pending" && unit.status !== "running";
}

export function formatDuration(t: TFunction, seconds: number | null): string {
  if (seconds == null) return "";
  const total = Math.round(seconds);
  const n = (v: number) => formatGroupedDecimal(v, 0);
  if (total < 60) return t("importSync.pipeline.durSec", { s: n(total) });
  if (total < 3600) return t("importSync.pipeline.durMinSec", { m: n(Math.floor(total / 60)), s: n(total % 60) });
  return t("importSync.pipeline.durHourMin", { h: n(Math.floor(total / 3600)), m: n(Math.floor((total % 3600) / 60)) });
}

/** The job the pane opens on: the first that failed, else the first that did not start, else none. */
function defaultSelection(p: IngestRunPipelineResponse): string | null {
  const firstOf = (kinds: ReadonlySet<IngestRunPipelineAnnotation["kind"]>) => p.annotations.find((a) => a.unit_id != null && kinds.has(a.kind))?.unit_id ?? null;
  return firstOf(new Set(["error", "timed_out"])) ?? firstOf(new Set(["blocked"]));
}

function allSteps(p: IngestRunPipelineResponse): IngestRunPipelineStep[] {
  return [...p.units.flatMap((u) => u.steps), ...p.steps];
}

export function IngestRunPipelinePane({
  runId,
  runStatus,
  unit,
}: {
  runId: number;
  /** The run's status when the opener knows it (a run in flight is asked again while it runs); else the payload's. */
  runStatus?: string;
  /** The job (unit) selected at first: «What the polls run» opens a unit's last run on that unit. */
  unit?: string | null;
}) {
  const { t } = useTranslation();
  const [known, setKnown] = useState<string | undefined>(runStatus);
  const query = useIngestRunPipeline(runId, runStatus ?? known ?? "unknown");
  const p = query.data;
  // Opened by id alone, the run's status comes with its payload; a finished run is then never asked again.
  const loadedStatus = p?.run.id === runId ? p.run.status : undefined;
  useEffect(() => {
    if (runStatus === undefined && loadedStatus !== undefined) setKnown(loadedStatus);
  }, [runStatus, loadedStatus]);
  const loading = queryShowsLoading(query);
  const loadError = queryLoadError(query);
  return (
    <section className={styles.pane} aria-label={p ? t(`importSync.ingest.kinds.${p.run.kind}`) : undefined}>
      {p ? <PaneBar p={p} /> : null}
      <div className={loadableClass(loading, styles.body)}>
        {loadError ? (
          <p className="error">{loadError instanceof Error ? loadError.message : t("common.loadFailed")}</p>
        ) : p ? (
          <PipelineBody key={`${p.run.id}:${unit ?? ""}`} p={p} initialUnit={unit ?? null} />
        ) : null}
      </div>
    </section>
  );
}

function PaneBar({ p }: { p: IngestRunPipelineResponse }) {
  const { t } = useTranslation();
  const run = p.run;
  const steps = allSteps(p);
  const failed = steps.filter((s) => !s.ok).length;
  const withNotices = steps.filter((s) => s.notices.length > 0).length;
  // A run in flight counts its jobs; one with no steps (lost, never started) has nothing to count.
  const inFlight = p.run.status === "requested" && p.layout === "pipeline";
  const done = p.units.length - p.counts.pending - p.counts.running;
  const counts: ReactNode[] = inFlight
    ? [
        <span key="r" className={styles.info}>
          {t("importSync.pipeline.inProgress", { done: formatGroupedDecimal(done, 0), n: formatGroupedDecimal(p.units.length, 0) })}
        </span>,
        failed ? (
          <span key="f" className={styles.neg}>
            {t("importSync.pipeline.failedN", { n: formatGroupedDecimal(failed, 0) })}
          </span>
        ) : null,
        withNotices ? (
          <span key="i" className={styles.info}>
            {t("importSync.pipeline.withNotices", { n: formatGroupedDecimal(withNotices, 0) })}
          </span>
        ) : null,
      ].filter(Boolean)
    : steps.length > 0
    ? [
        <span key="n">{t("importSync.pipeline.steps", { n: formatGroupedDecimal(steps.length, 0) })}</span>,
        failed ? (
          <span key="f" className={styles.neg}>
            {t("importSync.pipeline.failedN", { n: formatGroupedDecimal(failed, 0) })}
          </span>
        ) : (
          <span key="f" className={styles.pos}>
            {t("importSync.pipeline.noneFailed")}
          </span>
        ),
        withNotices ? (
          <span key="i" className={styles.info}>
            {t("importSync.pipeline.withNotices", { n: formatGroupedDecimal(withNotices, 0) })}
          </span>
        ) : null,
        p.run.seconds != null ? (
          <span key="d" className={styles.nowrap}>
            {formatDuration(t, p.run.seconds)}
          </span>
        ) : null,
      ].filter(Boolean)
    : [];
  return (
    <header className={styles.bar}>
      {counts.length > 0 ? <span className={styles.counts}>{joinDots(counts)}</span> : null}
      <span className={styles.why}>
        <span className={styles.k}>{t("importSync.pipeline.reason")}</span> {run.reason}
        {run.requested_at ? (
          <>
            <span className={styles.dot}>·</span>
            <span className={styles.k}>{t("importSync.pipeline.requested")}</span> <span className={styles.mono}>{formatWhen(run.requested_at)}</span>
          </>
        ) : null}
      </span>
    </header>
  );
}

function joinDots(parts: ReactNode[]): ReactNode[] {
  return parts.flatMap((part, i) =>
    i === 0
      ? [part]
      : [
          <span key={`dot${i}`} className={styles.dot}>
            ·
          </span>,
          part,
        ]
  );
}

function PipelineBody({ p, initialUnit }: { p: IngestRunPipelineResponse; initialUnit: string | null }) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState<string | null | undefined>(
    initialUnit != null && p.units.some((u) => u.id === initialUnit) ? initialUnit : undefined
  );
  const selected = chosen === undefined ? defaultSelection(p) : chosen;
  const unitById = new Map(p.units.map((u) => [u.id, u]));

  if (p.layout === "steps") {
    if (p.run.status === "requested") return <p className={styles.note}>{t("importSync.pipeline.running")}</p>;
    if (p.steps.length === 0) {
      return (
        <div className={styles.notes}>
          {p.run.error ? <p className={styles.note}>{p.run.error}</p> : null}
          <p className={styles.note}>{t("importSync.pipeline.noSteps")}</p>
        </div>
      );
    }
    return (
      <div className={styles.r2}>
        {p.run.error ? <p className={styles.note}>{p.run.error}</p> : null}
        <div className={styles.jpanel}>
          <StepList steps={p.steps} />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.r2}>
      <Annotations p={p} unitById={unitById} selected={selected} onSelect={setChosen} />
      <div className={styles.wide}>
        <Graph p={p} unitById={unitById} selected={selected} onSelect={setChosen} />
        <Legend p={p} />
        {selected && unitById.get(selected) ? (
          <div className={styles.jpanel}>
            <JobHead unit={unitById.get(selected)!} unitById={unitById} />
            <JobSteps unit={unitById.get(selected)!} unitById={unitById} />
          </div>
        ) : (
          <div className={cn(styles.jpanel, styles.empty)}>{t("importSync.pipeline.pickJob")}</div>
        )}
      </div>
      <div className={styles.narrow}>
        <JobList p={p} unitById={unitById} selected={selected} onSelect={setChosen} />
      </div>
      {p.steps.length ? (
        <div className={styles.jpanel}>
          <div className={styles.jhead}>
            <span className={styles.jheadName}>{t("importSync.pipeline.outsideJobs")}</span>
          </div>
          <StepList steps={p.steps} />
        </div>
      ) : null}
    </div>
  );
}

type UnitMap = Map<string, IngestRunPipelineUnit>;

function unitNames(ids: readonly string[], unitById: UnitMap): string {
  return ids.map((id) => unitById.get(id)?.label ?? id).join(", ");
}

function blockedWhy(t: TFunction, u: IngestRunPipelineUnit, unitById: UnitMap): string {
  return u.blocked_by.length ? t("importSync.pipeline.waitedFor", { names: unitNames(u.blocked_by, unitById) }) : t("importSync.pipeline.waitedUnknown");
}

function Annotations({
  p,
  unitById,
  selected,
  onSelect,
}: {
  p: IngestRunPipelineResponse;
  unitById: UnitMap;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  const errors = p.annotations.filter((a) => a.kind !== "notice");
  const notices = p.annotations.filter((a) => a.kind === "notice");
  if (!p.annotations.length) return null;
  const row = (a: IngestRunPipelineAnnotation, i: number) => {
    const unit = a.unit_id != null ? unitById.get(a.unit_id) : undefined;
    const icon: IconStatus = a.kind === "error" ? "failed" : a.kind;
    const blocked = a.kind === "blocked";
    const step = blocked ? t("importSync.pipeline.notStartedN", { n: formatGroupedDecimal(a.blocked_units.length, 0) }) : (a.step_label ?? "");
    const where = blocked
      ? a.blocked_by.length
        ? t("importSync.pipeline.waitedFor", { names: unitNames(a.blocked_by, unitById) })
        : t("importSync.pipeline.waitedUnknown")
      : (unit?.label ?? t("importSync.pipeline.runner"));
    const why = blocked ? unitNames(a.blocked_units, unitById) : (a.lines[0] ?? "");
    const more = a.kind === "blocked" ? 0 : Math.max(0, a.lines.length - 1);
    const content = (
      <>
        <StatusIcon status={icon} />
        <span className={styles.annStep}>{step}</span>
        <span className={styles.annWhere}>{where}</span>
        <span className={styles.annWhy}>
          {why}
          {more ? <span className={styles.annMore}> {t("importSync.pipeline.moreLines", { n: formatGroupedDecimal(more, 0) })}</span> : null}
        </span>
      </>
    );
    const current = unit != null && (unit.id === selected || (selected != null && a.blocked_units.includes(selected)));
    return unit ? (
      <button
        // Display-only list of one run (the pane remounts per run); entries can repeat, so none is a unique natural key.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        key={i}
        type="button"
        className={cn(styles.annRow, current && styles.annRowSel)}
        aria-current={current ? "true" : undefined}
        onClick={() => onSelect(unit.id)}
      >
        {content}
      </button>
    ) : (
      // Display-only list of one run (the pane remounts per run); entries can repeat, so none is a unique natural key.
      // react-doctor-disable-next-line react-doctor/no-array-index-as-key
      <div key={i} className={styles.annRow}>
        {content}
      </div>
    );
  };
  // A quiet list above the graph, not a panel: the bar already counts the errors and notices.
  return (
    <div className={styles.ann} role="group" aria-label={t("importSync.pipeline.annotations")}>
      {errors.map(row)}
      {notices.map((a, i) => row(a, errors.length + i))}
    </div>
  );
}

function StepStrip({ steps }: { steps: IngestRunPipelineStep[] }) {
  if (!steps.length) return null;
  return (
    <span className={styles.strip} aria-hidden="true">
      {steps.map((s, i) => (
        <i key={i} className={cn(styles.seg, styles[`seg_${stepStatus(s)}`])} />
      ))}
    </span>
  );
}

/** Why a quiet job found nothing: its imports' own reasons, as stored. */
function quietWhy(steps: IngestRunPipelineStep[]): string {
  return steps.flatMap((s) => (s.nothing ? [`${s.label}: ${s.nothing}`] : [])).join("\n");
}

function JobBox({ unit, selected, onSelect }: { unit: IngestRunPipelineUnit; selected: boolean; onSelect: (id: string) => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-node={unit.id}
      className={cn(styles.job, styles[`job_${unit.status}`], selected && styles.jobSel)}
      aria-pressed={selected}
      onClick={() => onSelect(unit.id)}
    >
      <span className={styles.jobTop}>
        <StatusIcon status={unit.status} />
        <span className={styles.jobName} title={unit.label}>
          {unit.label}
        </span>
      </span>
      <span className={styles.jobSub}>
        <StepStrip steps={unit.steps} />
        {/* A running job names what it does now; a step that failed before stays red in its strip. */}
        {unit.status === "running" ? (
          <span className={styles.jobRunning}>{unit.running_step?.label ?? t("importSync.pipeline.status.running")}</span>
        ) : unit.failed_step ? (
          <span className={styles.jobBad}>{unit.failed_step}</span>
        ) : unit.status === "blocked" || unit.status === "pending" ? (
          <span className={styles.jobMuted}>{t(`importSync.pipeline.status.${unit.status}`)}</span>
        ) : unit.status === "skipped" ? (
          <Tooltip content={unit.skipped.map((k) => `${k.label}: ${k.reason}`).join("\n")} focusable={false}>
            <span className={styles.jobMuted}>{t("importSync.pipeline.status.skipped")}</span>
          </Tooltip>
        ) : unit.status === "quiet" ? (
          <Tooltip content={quietWhy(unit.steps)} focusable={false}>
            <span className={styles.pill}>{t("importSync.pipeline.status.quiet")}</span>
          </Tooltip>
        ) : unit.notice_count ? (
          <span className={styles.info}>{t("importSync.pipeline.noticesN", { n: formatGroupedDecimal(unit.notice_count, 0) })}</span>
        ) : null}
        <span className={styles.jobDur}>{unitShowsDuration(unit) ? formatDuration(t, unit.seconds) || "—" : ""}</span>
      </span>
    </button>
  );
}

type Path = { d: string; blocked: boolean; selected: boolean };

/**
 * A box's place without its own translation: the selected job lifts a few pixels, and the
 * connectors stay where the box stands at rest (mid-transition too, so they never follow it).
 */
function untranslatedRect(el: HTMLElement): { left: number; right: number; top: number; bottom: number } {
  const r = el.getBoundingClientRect();
  const t = getComputedStyle(el).transform;
  if (t === "none") return r;
  const m = new DOMMatrixReadOnly(t);
  return { left: r.left - m.m41, right: r.right - m.m41, top: r.top - m.m42, bottom: r.bottom - m.m42 };
}

/**
 * The jobs by stage, with the waits between them drawn as elbow connectors measured from the
 * boxes (re-measured on resize); a wait that skips stages runs through the column gaps and a band
 * over the jobs. Idle jobs are not boxes: each column names them under its jobs.
 */
function Graph({
  p,
  unitById,
  selected,
  onSelect,
}: {
  p: IngestRunPipelineResponse;
  unitById: UnitMap;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [paths, setPaths] = useState<Path[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });

  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap || wrap.offsetParent == null) return;
    const box = wrap.getBoundingClientRect();
    const node = (id: string) => wrap.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`);
    const colEls = [...wrap.querySelectorAll<HTMLElement>("[data-col]")];
    const cols = colEls.map((c) => {
      const r = c.getBoundingClientRect();
      return { l: r.left - box.left, r: r.right - box.left };
    });
    const colOf = (el: HTMLElement) => colEls.indexOf(el.closest<HTMLElement>("[data-col]")!);
    const gapAfter = (i: number) => Math.round((cols[i]!.r + cols[i + 1]!.l) / 2);
    const jobsTop = [...wrap.querySelectorAll<HTMLElement>("[data-jobs]")].map((j) => j.getBoundingClientRect().top - box.top);
    const band = Math.min(...jobsTop) - 7;
    const R = 6;
    const out: Path[] = [];
    for (const e of p.edges) {
      const ae = node(e.from);
      const be = node(e.to);
      if (!ae || !be) continue; // an idle job has no box
      const ra = untranslatedRect(ae);
      const rb = untranslatedRect(be);
      const a = { l: ra.left - box.left, r: ra.right - box.left, t: ra.top - box.top, b: ra.bottom - box.top, cx: (ra.left + ra.right) / 2 - box.left, cy: (ra.top + ra.bottom) / 2 - box.top };
      const b = { l: rb.left - box.left, t: rb.top - box.top, cy: (rb.top + rb.bottom) / 2 - box.top };
      const ca = colOf(ae);
      const cb = colOf(be);
      let d: string;
      if (ca === cb) {
        d = b.t - a.b < 20 ? `M${a.cx},${a.b} V${b.t}` : `M${a.l},${a.cy} h-8 q-${R},0 -${R},${R} V${b.cy - R} q0,${R} ${R},${R} H${b.l}`;
      } else if (cb - ca > 1) {
        const g1 = gapAfter(ca);
        const g2 = gapAfter(cb - 1);
        d = `M${a.r},${a.cy} H${g1 - R} q${R},0 ${R},-${R} V${band + R} q0,-${R} ${R},-${R} H${g2 - R} q${R},0 ${R},${R} V${b.cy - R} q0,${R} ${R},${R} H${b.l}`;
      } else {
        const mx = Math.round((a.r + b.l) / 2);
        const dy = b.cy - a.cy;
        if (Math.abs(dy) < 2 * R) d = `M${a.r},${a.cy} C${mx},${a.cy} ${mx},${b.cy} ${b.l},${b.cy}`;
        else {
          const s = Math.sign(dy);
          d = `M${a.r},${a.cy} H${mx - R} q${R},0 ${R},${s * R} V${b.cy - s * R} q0,${s * R} ${R},${s * R} H${b.l}`;
        }
      }
      out.push({ d, blocked: e.blocked, selected: e.from === selected || e.to === selected });
    }
    setSize({ w: wrap.scrollWidth, h: wrap.scrollHeight });
    setPaths(out);
  }, [p, selected]);

  // A theme switch moves the boxes: the edges are drawn again in its own commit.
  const theme = useChartTheme();
  useLayoutEffect(() => {
    measure();
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measure, theme]);

  return (
    <div className={styles.graphWrap} ref={wrapRef}>
      <svg className={styles.edges} width={size.w} height={size.h} aria-hidden="true">
        {paths.map((x, i) => (
          <path key={i} d={x.d} className={cn(x.blocked && styles.edgeBlocked, x.selected && styles.edgeSel)} />
        ))}
      </svg>
      <div className={styles.graph}>
        {p.stages.map((stage) => {
          const units = stage.unit_ids.map((id) => unitById.get(id)!);
          const shown = units.filter((u) => u.status !== "idle");
          const idle = units.filter((u) => u.status === "idle");
          return (
            <div key={stage.stage} className={styles.col} data-col>
              <div className={styles.colHead}>
                <span>{t(`importSync.pipeline.stages.${stage.stage}`)}</span>
                <span className={styles.colN}>
                  {stage.bad ? (
                    <span className={styles.neg}>
                      {formatGroupedDecimal(stage.bad, 0)}/{formatGroupedDecimal(shown.length, 0)}
                    </span>
                  ) : (
                    formatGroupedDecimal(shown.length, 0)
                  )}
                </span>
              </div>
              <div className={styles.colJobs} data-jobs>
                {shown.map((u) => (
                  <JobBox key={u.id} unit={u} selected={u.id === selected} onSelect={onSelect} />
                ))}
              </div>
              {idle.length ? <div className={styles.colIdle}>{t("importSync.pipeline.idleList", { names: idle.map((u) => u.label).join(", ") })}</div> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Legend({ p }: { p: IngestRunPipelineResponse }) {
  const { t } = useTranslation();
  const item = (status: IngestRunPipelineUnitStatus) => (
    <span>
      <StatusIcon status={status} /> {t(`importSync.pipeline.status.${status}`)}
    </span>
  );
  return (
    <div className={styles.legend}>
      {p.counts.pending > 0 ? item("pending") : null}
      {p.counts.running > 0 ? item("running") : null}
      {item("ok")}
      {p.counts.quiet > 0 ? item("quiet") : null}
      {item("failed")}
      {item("timed_out")}
      {item("blocked")}
      {item("skipped")}
      <span>
        <span className={styles.lgLine} />
        {t("importSync.pipeline.legendWaits")}
      </span>
      <span>
        <span className={cn(styles.lgLine, styles.lgLineDash)} />
        {t("importSync.pipeline.legendBlocked")}
      </span>
    </div>
  );
}

function JobHead({ unit, unitById }: { unit: IngestRunPipelineUnit; unitById: UnitMap }) {
  const { t } = useTranslation();
  const after = unitNames(unit.after, unitById);
  return (
    <div className={styles.jhead}>
      <StatusIcon status={unit.status} />
      <span className={styles.jheadName}>{unit.label}</span>
      <span className={styles.jheadMeta}>
        {t(`importSync.pipeline.stages.${unit.stage}`)}
        {after ? ` · ${t("importSync.pipeline.after")}: ${after}` : ""}
      </span>
      <span className={styles.jheadDur}>{formatDuration(t, unit.seconds)}</span>
    </div>
  );
}

function JobSteps({ unit, unitById }: { unit: IngestRunPipelineUnit; unitById: UnitMap }) {
  const { t } = useTranslation();
  if (unit.status === "blocked") {
    return (
      <div className={styles.jempty}>
        <StatusIcon status="blocked" /> {t("importSync.pipeline.notStarted")} · {blockedWhy(t, unit, unitById)}
      </div>
    );
  }
  if (unit.status === "running") {
    return (
      <>
        {unit.steps.length || unit.skipped.length ? <StepList steps={unit.steps} skipped={unit.skipped} /> : null}
        <div className={styles.jempty}>
          <StatusIcon status="running" /> {unit.running_step ? `${unit.running_step.label} · ` : ""}
          {t("importSync.pipeline.stepRunning")}
        </div>
      </>
    );
  }
  if (unit.status === "pending") {
    return (
      <div className={styles.jempty}>
        <StatusIcon status="pending" /> {t("importSync.pipeline.notFinished")}
      </div>
    );
  }
  if (!unit.steps.length && !unit.skipped.length) return <div className={styles.jempty}>{t("importSync.pipeline.nothingToDo")}</div>;
  return <StepList steps={unit.steps} skipped={unit.skipped} />;
}

/**
 * A job's steps as a CI job log lists them: each failed step with its problems, any step with its
 * notices, then the steps the run left out, each with why (they are not steps: nothing ran).
 */
function StepList({ steps, skipped = [] }: { steps: IngestRunPipelineStep[]; skipped?: IngestRunPipelineSkip[] }) {
  const { t } = useTranslation();
  return (
    <ol className={styles.steps}>
      {steps.map((s, i) => {
        const status = stepStatus(s);
        return (
          // Display-only list of one run (the pane remounts per run); entries can repeat, so none is a unique natural key.
          // react-doctor-disable-next-line react-doctor/no-array-index-as-key
          <li key={i} className={cn(styles.step, status !== "ok" && status !== "quiet" && styles.stepBad)}>
            <div className={styles.stepLine}>
              <StatusIcon status={status} />
              <span className={styles.stepLabel}>{s.label}</span>
              {s.ok && s.first_read ? (
                <span className={styles.stepReason}>{t("importSync.pipeline.firstRead", s.first_read)}</span>
              ) : status === "quiet" ? (
                <Tooltip content={s.nothing}>
                  <span className={styles.pill}>{t("importSync.pipeline.status.quiet")}</span>
                </Tooltip>
              ) : (
                <span className={cn(styles.stepReason, styles[`text_${status}`])}>{status === "ok" ? "" : t(`importSync.pipeline.status.${status}`)}</span>
              )}
              <span className={styles.stepDur}>{formatDuration(t, s.seconds)}</span>
            </div>
            {s.problems.length ? <Lines lines={s.problems} kind="problem" /> : null}
            {s.notices.length ? <Lines lines={s.notices} kind="notice" /> : null}
          </li>
        );
      })}
      {skipped.map((k, i) => (
        // Display-only list of one run (the pane remounts per run); entries can repeat, so none is a unique natural key.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        <li key={`skip${i}`} className={cn(styles.step, styles.stepSkipped)}>
          <div className={styles.stepLine}>
            <StatusIcon status="skipped" />
            <span className={styles.stepLabel}>{k.label}</span>
            <span className={styles.stepReason}>{t("importSync.pipeline.status.skipped")}</span>
            <span className={styles.stepDur} />
          </div>
          <ul className={styles.lines}>
            <li>{k.reason}</li>
          </ul>
        </li>
      ))}
    </ol>
  );
}

const LINES_SHOWN = 3;

/** A step's stored lines, the first few shown and the rest behind «+n more». */
function Lines({ lines, kind }: { lines: string[]; kind: "problem" | "notice" }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, LINES_SHOWN);
  return (
    <ul className={cn(styles.lines, kind === "notice" && styles.linesNotice)}>
      {shown.map((line, i) => (
        // Display-only list of one run (the pane remounts per run); entries can repeat, so none is a unique natural key.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        <li key={i}>{line}</li>
      ))}
      {lines.length > LINES_SHOWN ? (
        <li>
          <button type="button" className={styles.moreBtn} onClick={() => setAll((v) => !v)} aria-expanded={all} data-ui-sound="expander">
            {all ? t("importSync.pipeline.fewerLines") : t("importSync.pipeline.moreLines", { n: formatGroupedDecimal(lines.length - LINES_SHOWN, 0) })}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

/** Narrow frames: the same jobs as a list by stage, each opening into its steps (the selected one open). */
function JobList({
  p,
  unitById,
  selected,
  onSelect,
}: {
  p: IngestRunPipelineResponse;
  unitById: UnitMap;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => {
    const isOpen = open.has(id) || id === selected;
    const next = new Set(open);
    if (isOpen) {
      next.delete(id);
      if (id === selected) onSelect(null);
    } else next.add(id);
    setOpen(next);
  };
  return (
    <div className={styles.jlist}>
      {p.stages.map((stage) => (
        <div key={stage.stage}>
          <div className={styles.jlistStage}>
            <span>{t(`importSync.pipeline.stages.${stage.stage}`)}</span>
            {stage.bad ? (
              <span className={styles.neg}>
                {formatGroupedDecimal(stage.bad, 0)}/{formatGroupedDecimal(stage.unit_ids.length, 0)}
              </span>
            ) : null}
          </div>
          {stage.unit_ids.map((id) => {
            const u = unitById.get(id)!;
            const isOpen = open.has(id) || id === selected;
            return (
              <div key={id} className={cn(styles.jl, styles[`jl_${u.status}`])}>
                <button type="button" className={styles.jlLine} data-row-click="" aria-expanded={isOpen} onClick={() => toggle(id)}>
                  <StatusIcon status={u.status} />
                  <span className={styles.jobName}>{u.label}</span>
                  <StepStrip steps={u.steps} />
                  {u.status === "running" ? (
                    <span className={styles.jobRunning}>{u.running_step?.label ?? t("importSync.pipeline.status.running")}</span>
                  ) : u.status === "quiet" ? (
                    <Tooltip content={quietWhy(u.steps)} focusable={false}>
                      <span className={styles.pill}>{t("importSync.pipeline.status.quiet")}</span>
                    </Tooltip>
                  ) : null}
                  <span className={styles.jobDur}>{unitShowsDuration(u) ? formatDuration(t, u.seconds) : ""}</span>
                  <span className={cn(styles.chev, isOpen && styles.chevOpen)} data-disclosure="" aria-hidden="true">
                    ›
                  </span>
                </button>
                {isOpen ? (
                  <div className={styles.jlBody} data-row-detail="">
                    <RowCopyLine
                      parts={[
                        u.label,
                        t(`importSync.pipeline.status.${u.status}`),
                        u.status === "running" ? u.running_step?.label : null,
                        unitShowsDuration(u) ? formatDuration(t, u.seconds) : null,
                      ]}
                    />
                    <JobSteps unit={u} unitById={unitById} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
