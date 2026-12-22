import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { aboutTraits } from "../../aboutTraits";
import { cn } from "../../cn";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import { useHoverCard } from "../ui/useHoverCard";
import { DASHBOARD_ALIAS_PATH } from "../../dashboardPath";
import styles from "./AboutArchitecture.module.css";

/**
 * The About page's «How it works» diagram: Sources → Ingest → Server → Client, each stage listing
 * its parts. Plain HTML on a CSS grid (one column when narrow, left to right from 62rem of its own
 * width); when wide, the arrows between stages are drawn from box to box on an SVG overlay
 * measured from the laid-out boxes. A part shows its name; its description is the app's hover
 * card (`AnchoredPopover`) on hover, keyboard focus or tap, or inline for every part with «Show
 * descriptions».
 */

type Tone = "personal" | "market" | "server" | "client";

/** An arrow between two named boxes (`data-node`), drawn only in the wide layout. */
type EdgeSpec = {
  from: string;
  to: string;
  tone: Tone;
  /** `demo.about.arch.edges.<label>`; a line break in the copy is a second line. */
  label: string;
  /** Leaves from the box's left side and arrives on the target's right (the server asking ingest). */
  back?: boolean;
  /** The start slides along its box's side to the target's height, so the line is straight. */
  snapFrom?: boolean;
  /** The end slides along the target's side to the start's height. */
  snapTo?: boolean;
  /** Sideways offset of the vertical run, so two arrows sharing a gutter do not overlap. */
  lane?: number;
  labelBelow?: boolean;
};

const EDGES: readonly EdgeSpec[] = [
  { from: "personal", to: "ingest", tone: "personal", label: "signIns", snapFrom: true, snapTo: true },
  { from: "typed", to: "recv", tone: "personal", label: "typed", lane: -9 },
  { from: "sched", to: "runner", tone: "server", label: "runRequests", lane: 9, back: true },
  { from: "market", to: "sync", tone: "market", label: "marketSync", snapFrom: true },
  { from: "market", to: "live", tone: "market", label: "marketLive", snapFrom: true, labelBelow: true },
  { from: "builders", to: "client", tone: "client", label: "json", snapTo: true },
];

type DrawnEdge = { key: string; tone: Tone; d: string; head: string; lx: number; ly: number; label: string };

/** Space kept between a sliding end and its box's corners (px). */
const SNAP_INSET = 12;
const CORNER_RADIUS = 7;
const LABEL_LINE_HEIGHT = 11;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** `square`: right-angled corners, and lines on pixel centres so a 1px stroke stays one pixel. */
function measureEdges(board: HTMLElement, labelLines: (label: string) => number, square: boolean): DrawnEdge[] {
  const round = square ? (n: number) => Math.floor(n) + 0.5 : (n: number) => Math.round(n * 10) / 10;
  const origin = board.getBoundingClientRect();
  const boxOf = (node: string) => {
    const el = board.querySelector<HTMLElement>(`[data-node="${node}"]`);
    if (!el) throw new Error(`about diagram: no box named ${node}`);
    const r = el.getBoundingClientRect();
    return { left: r.left - origin.left, right: r.right - origin.left, top: r.top - origin.top, bottom: r.bottom - origin.top };
  };
  return EDGES.map((e) => {
    const a = boxOf(e.from);
    const b = boxOf(e.to);
    const x1 = e.back ? a.left : a.right;
    const dir = e.back ? -1 : 1;
    // The line stops short of the box; the arrowhead closes the gap.
    const x2 = (e.back ? b.right : b.left) - dir * 6;
    let y1 = (a.top + a.bottom) / 2;
    let y2 = (b.top + b.bottom) / 2;
    if (e.snapTo) y2 = clamp(y1, b.top + SNAP_INSET, b.bottom - SNAP_INSET);
    if (e.snapFrom) y1 = clamp(y2, a.top + SNAP_INSET, a.bottom - SNAP_INSET);
    const lines = labelLines(e.label);
    let d: string;
    let lx: number;
    let ly: number;
    if (Math.abs(y1 - y2) < 1) {
      d = `M${round(x1)} ${round(y1)}H${round(x2)}`;
      lx = (x1 + x2) / 2;
      ly = e.labelBelow ? y1 + 14 : y1 - 7 - (lines - 1) * LABEL_LINE_HEIGHT;
    } else {
      const mx = (x1 + x2) / 2 + (e.lane ?? 0);
      const r = square ? 0 : Math.min(CORNER_RADIUS, Math.abs(y2 - y1) / 2);
      const sy = Math.sign(y2 - y1);
      d =
        `M${round(x1)} ${round(y1)}H${round(mx - dir * r)}Q${round(mx)} ${round(y1)} ${round(mx)} ${round(y1 + sy * r)}` +
        `V${round(y2 - sy * r)}Q${round(mx)} ${round(y2)} ${round(mx + dir * r)} ${round(y2)}H${round(x2)}`;
      lx = mx;
      ly = e.back ? Math.min(y1, y2) - 22 : (y1 + y2) / 2 + 8;
    }
    const tip = x2 + dir * 6;
    const head = `${round(tip)},${round(y2)} ${round(tip - dir * 8)},${round(y2 - 4)} ${round(tip - dir * 8)},${round(y2 + 4)}`;
    return { key: `${e.from}-${e.to}`, tone: e.tone, d, head, lx: round(lx), ly: round(ly), label: e.label };
  });
}

/** «Show descriptions» is on: every part prints its description inline. */
const ShowDescriptionsContext = createContext(false);

const TONE_CLASS: Record<Tone, string | undefined> = {
  personal: styles.tonePersonal,
  market: styles.toneMarket,
  server: styles.toneServer,
  client: styles.toneClient,
};

function Part({
  k,
  node,
  as: Tag = "div",
  className,
}: {
  /** Path under `demo.about.arch` holding `name` and `desc`. */
  k: string;
  /** The name an arrow finds this box by; such a box carries its stage's colour. */
  node?: string;
  as?: "div" | "li";
  className?: string;
}) {
  const { t } = useTranslation();
  const showAll = useContext(ShowDescriptionsContext);
  const ref = useRef<HTMLDivElement & HTMLLIElement>(null);
  const { open, setOpen, schedule, cancel, toggle } = useHoverCard();
  const name = t(`demo.about.arch.${k}.name`);
  const desc = t(`demo.about.arch.${k}.desc`);
  // Names only: the description is the app's hover card (hover, keyboard focus, tap), and stays
  // in the box off screen for a screen reader. With «Show descriptions» it is inline, no card.
  const card = !showAll;
  return (
    <>
      <Tag
        ref={ref}
        className={cn(styles.part, node && styles.partFlow, className)}
        tabIndex={0}
        data-node={node}
        onMouseEnter={card ? () => schedule(true) : undefined}
        onMouseLeave={card ? () => schedule(false) : undefined}
        onFocus={card ? () => schedule(true) : undefined}
        onBlur={card ? () => schedule(false) : undefined}
        onClick={card ? toggle : undefined}
      >
        <b>{name}</b>
        <span className={card ? "visually-hidden" : styles.desc}>{desc}</span>
      </Tag>
      {card ? (
        <AnchoredPopover
          triggerRef={ref}
          isOpen={open}
          onOpenChange={setOpen}
          ariaLabel={name}
          interactive={false}
          placement="top"
          className={styles.card}
          onMouseEnter={cancel}
          onMouseLeave={() => schedule(false)}
        >
          {desc}
        </AnchoredPopover>
      ) : null}
    </>
  );
}

/** A short arrow down between two rows of a stage, one line per box of the row. */
function Hop({ label, lines = 1 }: { label?: string; lines?: 1 | 2 }) {
  return (
    <div className={cn(styles.hop, lines === 2 && styles.hopPair)} aria-hidden="true">
      <i />
      {lines === 2 ? <i /> : null}
      {label ? <em>{label}</em> : null}
    </div>
  );
}

function HopAcross() {
  return (
    <div className={styles.hopAcross} aria-hidden="true">
      <i />
    </div>
  );
}

/** A stage-to-stage arrow of the stacked layout (the wide layout draws `EDGES` instead). */
function Wire({ tone, label, up }: { tone: Tone; label: string; up?: boolean }) {
  return (
    <div className={cn(styles.wire, up && styles.wireUp, TONE_CLASS[tone])} aria-hidden="true">
      <span className={styles.wireLabel}>{label}</span>
      <i />
    </div>
  );
}

function StageHeader({ title, link }: { title: string; link?: ReactNode }) {
  return (
    <header className={styles.stageHeader}>
      <h3 className={styles.stageTitle}>{title}</h3>
      {link}
    </header>
  );
}

const PERSONAL_PARTS = ["banks", "cards", "brokers", "pension", "lender", "home"] as const;
const MARKET_PARTS = ["bcentral", "yahoo", "coingecko", "regulator", "funds"] as const;
const CLIENT_PARTS = ["shows", "follows", "currency"] as const;

export function AboutArchitecture({ titleId }: { titleId: string }) {
  const { t, i18n } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const square = aboutTraits.use().layout === "window";
  const boardRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [edges, setEdges] = useState<DrawnEdge[]>([]);

  const edgeLabel = (key: string) => t(`demo.about.arch.edges.${key}`);

  // Measured after layout and again whenever the board resizes; the boxes also move when the
  // descriptions open or the language changes (the dependencies) and when the web fonts arrive.
  useLayoutEffect(() => {
    const board = boardRef.current;
    const svg = svgRef.current;
    if (!board || !svg) return;
    let live = true;
    const draw = () => {
      if (!live) return;
      // The stylesheet shows the overlay only in the wide layout (a container query).
      const wide = getComputedStyle(svg).display !== "none";
      const next = wide ? measureEdges(board, (label) => t(`demo.about.arch.edges.${label}`).split("\n").length, square) : [];
      setEdges((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(board);
    void document.fonts?.ready.then(draw);
    return () => {
      live = false;
      ro.disconnect();
    };
  }, [showAll, i18n.language, t, square]);

  return (
    <div className={cn(styles.arch, showAll && styles.descOn)}>
      <div className={styles.titleRow}>
        <h2 id={titleId} className={styles.title}>
          {t("demo.about.howTitle")}
        </h2>
        <label className={styles.showAll}>
          {t("demo.about.showDescriptions")}
          <input type="checkbox" role="switch" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
        </label>
      </div>

      <ShowDescriptionsContext.Provider value={showAll}>
      <div ref={boardRef} className={styles.board}>
        <section className={cn(styles.stage, styles.sources)}>
          <StageHeader title={t("demo.about.arch.sources.title")} />
          <div className={styles.subs}>
            <div className={cn(styles.sub, styles.tonePersonal)} data-node="personal">
              <div className={styles.subHead}>
                <h4 className={styles.subTitle}>{t("demo.about.arch.sources.personal.title")}</h4>
                <Link to="/panel/documents" className={styles.go}>
                  {t("demo.about.arch.sources.personal.link")}
                </Link>
              </div>
              <ul className={styles.parts}>
                {PERSONAL_PARTS.map((id) => (
                  <Part key={id} as="li" k={`sources.personal.parts.${id}`} />
                ))}
              </ul>
            </div>
            <div className={cn(styles.sub, styles.toneMarket)} data-node="market">
              <div className={styles.subHead}>
                <h4 className={styles.subTitle}>{t("demo.about.arch.sources.market.title")}</h4>
                <Link to="/rates" className={styles.go}>
                  {t("demo.about.arch.sources.market.link")}
                </Link>
              </div>
              <ul className={styles.parts}>
                {MARKET_PARTS.map((id) => (
                  <Part key={id} as="li" k={`sources.market.parts.${id}`} />
                ))}
              </ul>
            </div>
          </div>
        </section>

        <Wire tone="personal" label={edgeLabel("signIns")} />

        <section className={cn(styles.stage, styles.ingest, styles.tonePersonal)} data-node="ingest">
          <StageHeader
            title={t("demo.about.arch.ingest.title")}
            link={
              <Link to="/panel/activity" className={styles.go}>
                {t("demo.about.arch.ingest.link")}
              </Link>
            }
          />
          <div className={styles.flow}>
            <Part k="ingest.parts.runner" node="runner" />
            <Hop lines={2} label={t("demo.about.arch.ingest.hops.starts")} />
            <div className={styles.pair}>
              <Part k="ingest.parts.web" />
              <Part k="ingest.parts.mail" />
            </div>
            <Hop lines={2} label={t("demo.about.arch.ingest.hops.documents")} />
            <Part k="ingest.parts.parsers" />
            <Hop label={t("demo.about.arch.ingest.hops.rows")} />
            <Part k="ingest.parts.typed" node="typed" />
          </div>
        </section>

        {/* Stacked, the three flows between ingest and server side by side: payloads down, run
            requests up, market data down. */}
        <div className={styles.wireRow}>
          <Wire tone="personal" label={edgeLabel("typed")} />
          <Wire tone="server" label={edgeLabel("runRequests")} up />
          <Wire tone="market" label={edgeLabel("marketStacked")} />
        </div>

        <section className={cn(styles.stage, styles.server, styles.toneServer)}>
          <StageHeader
            title={t("demo.about.arch.server.title")}
            link={
              <Link to="/panel/activity" className={styles.go}>
                {t("demo.about.arch.server.link")}
              </Link>
            }
          />
          <div className={styles.core}>
            <div className={styles.intake}>
              <div className={styles.group}>
                <div className={cn(styles.intakeRow, styles.intakeControl)}>
                  <Part k="server.parts.sched" node="sched" />
                </div>
                <div className={styles.intakeRow}>
                  <Part k="server.parts.recv" node="recv" />
                  <HopAcross />
                </div>
              </div>
              <div className={styles.group}>
                <div className={styles.intakeRow}>
                  <Part k="server.parts.sync" node="sync" />
                  <HopAcross />
                </div>
                <div className={styles.intakeRow}>
                  <Part k="server.parts.live" node="live" />
                  <HopAcross />
                </div>
              </div>
            </div>
            <Part k="server.parts.sqlite" className={styles.database} />
            <div className={styles.compute}>
              <div className={styles.computeRow}>
                <HopAcross />
                <Part k="server.parts.marks" />
              </div>
              <Hop />
              <Part k="server.parts.builders" node="builders" />
              <div className={styles.side}>
                <div className={styles.sideNote} aria-hidden="true">
                  {t("demo.about.arch.server.keepFresh")}
                </div>
                <Part k="server.parts.registry" />
                <Part k="server.parts.warmer" />
              </div>
              <div className={cn(styles.computeRow, styles.computeLast)}>
                <HopAcross />
                <Part k="server.parts.checks" />
              </div>
            </div>
          </div>
        </section>

        <Wire tone="client" label={edgeLabel("jsonStacked")} />

        <section className={cn(styles.stage, styles.client, styles.toneClient)} data-node="client">
          <div className={styles.hereMark}>
            <span className={styles.hereLabel}>
              <i className={styles.hereDot} aria-hidden="true" />
              {t("demo.about.youAreHere")}
            </span>
            <i className={styles.hereArrow} aria-hidden="true" />
          </div>
          <StageHeader title={t("demo.about.arch.client.title")} />
          <ul className={styles.parts}>
            {CLIENT_PARTS.map((id) => (
              <Part key={id} as="li" k={`client.parts.${id}`} />
            ))}
          </ul>
          <Link to={DASHBOARD_ALIAS_PATH} className={cn(styles.go, styles.clientLink)}>
            {t("demo.about.openDashboard")}
          </Link>
        </section>

        <svg ref={svgRef} className={styles.edges} aria-hidden="true">
          {edges.map((e) => {
            const lines = edgeLabel(e.label).split("\n");
            return (
              <g key={e.key} className={TONE_CLASS[e.tone]}>
                <path className={styles.edgeLine} d={e.d} />
                <polygon className={styles.edgeHead} points={e.head} />
                <text className={styles.edgeLabel} x={e.lx} y={e.ly}>
                  {lines.map((line, i) => (
                    <tspan key={line} x={e.lx} dy={i === 0 ? 0 : LABEL_LINE_HEIGHT}>
                      {line}
                    </tspan>
                  ))}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      </ShowDescriptionsContext.Provider>

      <p className={styles.note}>{t("demo.about.pipelineNote")}</p>
    </div>
  );
}
