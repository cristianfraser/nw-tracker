import { prefersReducedMotion } from "../reducedMotion";
import { aboutTraits } from "../aboutTraits";
import { Component, startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type HTMLAttributes, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ChartEntranceGateContext } from "../components/charts/chartEntrance";
import { Link, useLocation } from "react-router-dom";
import { Trans } from "react-i18next";
import { useTranslation } from "../i18n";
import { cn } from "../cn";
import { whenBrowserIdle } from "../browserIdle";
import { DashboardPage } from "./DashboardPage";
import {
  DashboardAboutPreviewContext,
  DashboardChromeHeldContext,
  DashboardFoldContext,
  DashboardStripReadyContext,
  type DashboardFold,
} from "../dashboardFold";
import { DASHBOARD_ALIAS_PATH } from "../dashboardPath";
import { dashboardPreviewEndTile } from "../dashboardLayout";
import { useLayoutTier, type LayoutTier } from "../useIsNarrowViewport";
import { tapPress } from "../tapPress";
import { skipNextScrollRestore } from "../useScrollMemory";
import { DEMO_REPO_URL } from "../components/layout/DemoTour";
import { AboutArchitecture } from "../components/demo/AboutArchitecture";
import { AboutFeatures } from "../components/demo/AboutFeatures";
import { TryTheme } from "../components/demo/TryTheme";
import { AboutPreviewWindow } from "../components/demo/AboutPreviewWindow";
import { setDemoDashboardMovingIn } from "../demoTickerGate";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { prefetchDashboardTopStrip, useMarketTicker } from "../queries/hooks";
import styles from "./DemoHomePage.module.css";

const CONTACT_EMAIL = "cristian.fraser@gmail.com";

/** Who signs the About page's first-person paragraph (the author; a name, not copy). */
const AUTHOR_NAME = "Cristian";

/** The demo person's story, one labelled row per fact (`demo.about.story.<id>`). */
const STORY_ROWS = ["who", "data", "us", "chile", "taxes"] as const;

/** The tax side of the story, behind a disclosure (`demo.about.tax.<id>`). */
const TAX_ROWS = ["residency", "y2024", "from2025", "forms", "order", "before"] as const;

/** A row of the story: a short label and its fact, whose asides (`<m>`) read quieter. */
function FactRow({ k }: { k: string }) {
  const { t } = useTranslation();
  return (
    <li className={styles.fact}>
      <span className={styles.factLabel}>{t(`${k}.label`)}</span>
      <span className={styles.factText}>
        <Trans i18nKey={`${k}.text`} components={{ m: <span className={styles.aside} /> }} />
      </span>
    </li>
  );
}

/** The About text's fade-out at the start of the move in (`.modeDashboard.foldOnly .intro`); the
 * page returns to the top once it is invisible. */
const INTRO_FADE_OUT_MS = 200;

/**
 * True once the browser has been idle after mount (`requestIdleCallback`, else a short timeout),
 * for low-priority work after the first paint. Stays true; `wanted` false skips the wait.
 */
function useIdleAfterMount(wanted: boolean): boolean {
  const [idle, setIdle] = useState(!wanted);
  useEffect(() => {
    if (idle) return;
    return whenBrowserIdle(() => startTransition(() => setIdle(true)), { timeoutMs: 2000, fallbackDelayMs: 300 });
  }, [idle]);
  return idle;
}

/** Longest the move into place may take before the rest of the dashboard renders anyway. */
const MOVE_IN_FALLBACK_MS = 1200;

/** Longest the preview's fade-in may take before the net-worth lines draw in anyway (fade 0.45 s). */
const REVEAL_FADE_FALLBACK_MS = 700;

/** Space kept below the net-worth chart's legend when the About preview is cut there (px). */
const PREVIEW_BOTTOM_GAP_PX = 16;

/** How dark the phone's pinned preview gets behind the About text, and after how much scroll. */
const SCRIM_MAX_OPACITY = 0.5;
const SCRIM_FULL_AT_SCREENS = 0.6;

/** An element's offset from the document top in layout pixels (transforms do not count). */
function layoutTop(el: HTMLElement): number {
  let top = 0;
  for (let e: HTMLElement | null = el; e; e = e.offsetParent as HTMLElement | null) top += e.offsetTop;
  return top;
}

/**
 * The About preview's height: the dashboard down to the end of its tier's last first-screen tile
 * (the net-worth chart, legend included, on desktop; «Upcoming» on a phone,
 * `dashboardPreviewEndTile`), measured in the untransformed layout and kept current as it loads or
 * resizes.
 */
function usePreviewHeight(frameRef: RefObject<HTMLDivElement | null>, tier: LayoutTier): number | null {
  const [height, setHeight] = useState<number | null>(null);
  // The cleanup below disconnects both observers.
  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // The end tile's size, and everything above it: the cards strip grows when its real numbers
    // replace the placeholders, which moves the chart down without resizing it.
    const observed = new Map<string, HTMLElement>();
    const watch = (selector: string): HTMLElement | null => {
      const el = frame.querySelector<HTMLElement>(selector);
      const prev = observed.get(selector);
      if (el !== prev) {
        if (prev) ro.unobserve(prev);
        if (el) ro.observe(el);
        if (el) observed.set(selector, el);
        else observed.delete(selector);
      }
      return el;
    };
    const measure = () => {
      watch('[data-tile="strip"]');
      const tile = watch(`[data-tile="${dashboardPreviewEndTile(tier)}"]`);
      // No box: not mounted yet, or the preview is out for a theme switch's first frame.
      if (!tile || tile.offsetParent === null) return;
      setHeight(layoutTop(tile) + tile.offsetHeight - layoutTop(frame) + PREVIEW_BOTTOM_GAP_PX);
    };
    // From an observer the height is committed at once: left to React's own scheduling it lands a
    // frame after the layout that asked for it (seen on a theme switch).
    const measureNow = () => flushSync(measure);
    const ro = new ResizeObserver(measureNow);
    ro.observe(frame);
    // The tile mounts with the dashboard's first render; watch for it until then.
    const mo = new MutationObserver(measureNow);
    mo.observe(frame, { childList: true, subtree: true });
    measure();
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [frameRef, tier]);
  return height;
}

/**
 * Where the preview stood on screen when the page switched mode, the transform it wore, and how
 * far its cards strip sat below its top (layout pixels).
 */
type FrameMoveStart = { left: number; top: number; transform: string; stripOffset: number };

/** How far the dashboard's cards strip sits below the preview's top, untransformed (0 without it). */
function stripOffsetIn(frame: HTMLElement): number {
  const strip = frame.querySelector<HTMLElement>('[data-tile="strip"]');
  return strip ? layoutTop(strip) - layoutTop(frame) : 0;
}

/**
 * Reads where the preview stands just before a commit that switches the page between About and
 * the dashboard (`getSnapshotBeforeUpdate`, so before React changes the DOM) and hands it on once
 * the commit is done. The switch can move what is seen (on a phone the dashboard's top strip appears
 * above the cards), so the move must start from here, not from the new place.
 */
class FrameMoveSnapshot extends Component<{
  mode: boolean;
  read: () => FrameMoveStart | null;
  onSwitch: (start: FrameMoveStart) => void;
}> {
  override getSnapshotBeforeUpdate(prev: Readonly<{ mode: boolean }>): FrameMoveStart | null {
    return prev.mode === this.props.mode ? null : this.props.read();
  }

  override componentDidUpdate(_prev: unknown, _state: unknown, start: FrameMoveStart | null): void {
    if (start) this.props.onSwitch(start);
  }

  override render(): null {
    return null;
  }
}

/** Nothing moves: the reader asked for less motion, or the theme lays the page out as windows. */
function holdsStill(): boolean {
  return prefersReducedMotion() || aboutTraits.get().layout === "window";
}

/** The side that is out of view takes no focus, clicks or reading. */
function inertWhen(off: boolean): HTMLAttributes<HTMLElement> {
  return off ? { inert: true, "aria-hidden": true } : {};
}

/**
 * The hosted demo's `/` (About) and `/dashboard`, as one page: the dashboard stays mounted for
 * both, drawn small and tilted beside the About text on `/` and in place on `/dashboard`. Going
 * from one to the other is a CSS transition on the same instance, so nothing reloads.
 *
 * In a window layout (`--about-layout`) About shows a window with the dashboard framed at a phone's
 * width (AboutPreviewWindow) instead; the mounted dashboard stays laid out but out of sight, so
 * `/dashboard` and a theme switch are complete at once.
 */
export function DemoHomePage() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const about = pathname === "/";
  const { layout, brandInHeading } = aboutTraits.use();
  const inWindows = layout === "window";
  const frameRef = useRef<HTMLDivElement>(null);
  // Below-the-fold tiles render only once the dashboard has finished moving into place; a direct
  // load of /dashboard renders them at once. Coming back to About drops them again, so every move
  // in animates the first screen alone.
  const [full, setFull] = useState(!about);
  const tier = useLayoutTier();
  const previewHeight = usePreviewHeight(frameRef, tier);
  // Leaving a scrolled About: the page stays in its About state (pinned preview, text fading out)
  // until it is back at the top, and only then is the preview released and moved in. Decided while
  // rendering the route change, so the dashboard state never reaches the screen first.
  const [leaving, setLeaving] = useState(false);
  const [lastAbout, setLastAbout] = useState(about);
  if (lastAbout !== about) {
    setLastAbout(about);
    setLeaving(!about && window.scrollY > 0 && !holdsStill());
  }
  const shownAbout = about || leaving;
  if (shownAbout && full) setFull(false);
  // The tiles below the fold are rendered hidden once the browser is idle on About (their own
  // queries stay off), so the move ends with nothing to render and no layout change.
  const belowFoldRendered = useIdleAfterMount(!full);
  const fold: DashboardFold = full ? "full" : belowFoldRendered ? "hidden" : "cut";
  // The ticker is held back on About; keep its prices loaded meanwhile so it is ready the
  // moment it mounts.
  const { displayUnit } = useDisplayPreferences();
  useMarketTicker(displayUnit);
  // The dashboard's own chrome (the phone's clock line and activity banner, the desktop clocks)
  // mounts when the move in starts; its data is loaded on About, so its height is known then.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (about && belowFoldRendered) prefetchDashboardTopStrip(queryClient);
  }, [about, belowFoldRendered, queryClient]);

  // While the dashboard moves in from About the app shell keeps the ticker unmounted. A layout
  // effect, so the ticker never paints for a frame on the way in.
  // One element for the page's life: the route change re-renders this host, never the dashboard
  // (which reads no route) — it only re-renders for its own data and the two contexts below.
  const dashboard = useMemo(() => <DashboardPage />, []);

  // The preview stays invisible until the dashboard's cards carry real numbers (no zero
  // placeholder, no growing height): then, once its height was measured at the loaded size, it
  // fades in. Stays shown for the page's life.
  const [stripReady, setStripReady] = useState(false);
  const markStripReady = useCallback(() => setStripReady(true), []);
  const [previewShown, setPreviewShown] = useState(false);
  // Revealed on About, the tilted preview fades in rising into place (the shared `reveal-in`
  // animation, styles/motion.css); revealed on a direct /dashboard load it only fades: there the
  // frame is the page, and a `translate` would briefly offset its fixed-position children.
  const [revealRises, setRevealRises] = useState(false);
  // Read when the preview is shown, not a reason to show it again.
  const revealRisesNow = useEffectEvent(() => about);
  useEffect(() => {
    if (!stripReady || previewShown) return;
    // Two frames (the strip's resize re-measures the height before paint), or a short timer when
    // frames do not run (a background tab), whichever comes first.
    let second = 0;
    const show = () => {
      setRevealRises(revealRisesNow() && aboutTraits.get().layout === "overlay");
      setPreviewShown(true);
    };
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(show);
    });
    const fallback = window.setTimeout(show, 120);
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      window.clearTimeout(fallback);
    };
  }, [stripReady, previewShown]);
  // The charts inside start their entrance only once the preview is fully shown: its fade-in is
  // over (the `reveal-in` animation on About, the opacity transition on a direct /dashboard load).
  // With reduced motion charts have no entrance, so nothing waits.
  const [previewRevealed, setPreviewRevealed] = useState(false);
  useEffect(() => {
    if (!previewShown || previewRevealed) return;
    const frame = frameRef.current;
    if (!frame || holdsStill()) {
      setPreviewRevealed(true);
      return;
    }
    const done = () => setPreviewRevealed(true);
    const onAnimationEnd = (e: AnimationEvent) => {
      if (e.target === frame && e.animationName === "reveal-fade") done();
    };
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.target === frame && e.propertyName === "opacity") done();
    };
    frame.addEventListener("animationend", onAnimationEnd);
    frame.addEventListener("transitionend", onTransitionEnd);
    // A fade that never reports its end (a background tab, an interrupted transition).
    const fallback = window.setTimeout(done, REVEAL_FADE_FALLBACK_MS);
    return () => {
      frame.removeEventListener("animationend", onAnimationEnd);
      frame.removeEventListener("transitionend", onTransitionEnd);
      window.clearTimeout(fallback);
    };
  }, [previewShown, previewRevealed]);
  const movingIn = !about && !full;
  useLayoutEffect(() => {
    setDemoDashboardMovingIn(movingIn);
  }, [movingIn]);
  useLayoutEffect(() => () => setDemoDashboardMovingIn(false), []);

  // The preview is pinned while About scrolls (sticky at its own resting offset, `--about-frame-top`),
  // so the page can return to the top behind it without the dashboard moving.
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!about || !host) return;
    // The host is never transformed: its on-screen top plus the scroll is its document offset.
    // Written straight to the element: a state update here would also flush the preview height
    // measured in this commit, before the charts inside have their new size.
    const measure = () => host.style.setProperty("--about-frame-top", `${Math.round(host.getBoundingClientRect().top + window.scrollY)}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(document.documentElement);
    return () => ro.disconnect();
    // A theme's layout moves the host (the ticker's room): measured in the same commit, or the
    // preview's first frame is pinned at the other theme's offset.
  }, [about, layout]);

  // A window layout's preview shrinks to what is left of the text beside it, so it never reaches
  // the next section. CSS has no height that follows the scroll in every browser (Firefox
  // has no scroll-driven animations), so it is written to the preview's wrapper: once per scroll
  // event, which the browser gives once a frame. Only the two-column rule reads it.
  const slotRef = useRef<HTMLDivElement>(null);
  const howRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    const beside = howRef.current?.firstElementChild;
    if (!inWindows || !shownAbout || !slot || !beside) return;
    const fit = () => {
      const room = Math.floor(beside.getBoundingClientRect().bottom - slot.getBoundingClientRect().top);
      slot.style.setProperty("--about-window-room", `${room}px`);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(beside);
    ro.observe(document.documentElement);
    window.addEventListener("scroll", fit, { passive: true });
    window.addEventListener("resize", fit);
    return () => {
      ro.disconnect();
      window.removeEventListener("scroll", fit);
      window.removeEventListener("resize", fit);
    };
  }, [inWindows, shownAbout]);

  // On a phone the pinned preview dims as the text scrolls over it. Written straight to the scrim:
  // a custom property on the host would restyle the whole dashboard on every scroll. Leaving About
  // drops the inline value and the scrim fades out with the move (`.modeDashboard .scrim`).
  const scrimRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const scrim = scrimRef.current;
    if (!shownAbout || tier !== "m" || inWindows || !scrim) return;
    const dim = () => {
      const covered = Math.min(1, Math.max(0, window.scrollY / (window.innerHeight * SCRIM_FULL_AT_SCREENS)));
      scrim.style.opacity = String(covered * SCRIM_MAX_OPACITY);
    };
    dim();
    window.addEventListener("scroll", dim, { passive: true });
    return () => {
      window.removeEventListener("scroll", dim);
      scrim.style.removeProperty("opacity");
    };
  }, [shownAbout, tier, inWindows]);

  // Into the dashboard: it opens at the top. The scroll memory leaves this arrival alone (it would
  // restore an earlier /dashboard position mid-move). From a scrolled About the text fades out,
  // then the page switches to the dashboard, returns to the top and the preview moves in from
  // where it stood (the move's layout effect below).
  const wasAbout = useRef(about);
  useLayoutEffect(() => {
    const leftAbout = wasAbout.current && !about;
    wasAbout.current = about;
    if (!leftAbout) return;
    skipNextScrollRestore(pathname);
    if (window.scrollY === 0) return;
    if (!leaving) {
      // Reduced motion: no fade, straight to the top.
      window.scrollTo({ top: 0 });
      return;
    }
    // Synchronous, so the switch, the return to the top and the move's start land in one frame.
    const toTop = window.setTimeout(() => flushSync(() => setLeaving(false)), INTRO_FADE_OUT_MS);
    return () => window.clearTimeout(toTop);
    // `leaving` is read once, on the commit that left About.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [about, pathname]);

  // The move between About and the dashboard starts where the preview stood (FLIP): the switch
  // may move what is seen (on a phone the dashboard's top strip appears above the cards), so the
  // preview is put back where it was seen, wearing the transform it wore, and the transition takes
  // it from there to its new place. On desktop the box does not move and this does nothing.
  const pinRef = useRef<HTMLDivElement>(null);
  const moveStart = useRef<FrameMoveStart | null>(null);
  const readMoveStart = useCallback((): FrameMoveStart | null => {
    const pin = pinRef.current;
    const frame = frameRef.current;
    if (!pin || !frame) return null;
    // The pin is never transformed: its box is where the preview's untransformed box stands.
    const box = pin.getBoundingClientRect();
    return { left: box.left, top: box.top, transform: getComputedStyle(frame).transform, stripOffset: stripOffsetIn(frame) };
  }, []);
  const noteMoveStart = useCallback((start: FrameMoveStart) => {
    moveStart.current = start;
  }, []);
  useLayoutEffect(() => {
    const start = moveStart.current;
    moveStart.current = null;
    const pin = pinRef.current;
    const frame = frameRef.current;
    if (!start || !pin || !frame || holdsStill()) return;
    // Both pages open at the top for the move: the dashboard always did, and back on About the
    // preview lands at its place under the text (the scroll memory would move it after the start).
    if (shownAbout) skipNextScrollRestore(pathname);
    if (window.scrollY !== 0) window.scrollTo({ top: 0 });
    const end = pin.getBoundingClientRect();
    const dx = start.left - end.left;
    // The cards strip stays where it was seen: the switch adds or removes the phone's top strip
    // above it (clocks, activity banner), which would otherwise shift it inside the moving preview.
    // That shift is drawn at the old transform's vertical scale.
    const scaleY = start.transform === "none" ? 1 : new DOMMatrix(start.transform).m22;
    const dy = start.top - end.top - (stripOffsetIn(frame) - start.stripOffset) * scaleY;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    frame.style.transition = "none";
    frame.style.transform = `translate(${dx}px, ${dy}px)${start.transform === "none" ? "" : ` ${start.transform}`}`;
    // Read once, so the start is the style the transition leaves from.
    void getComputedStyle(frame).transform;
    frame.style.removeProperty("transition");
    frame.style.removeProperty("transform");
    // `pathname` is read on the commit that switched the mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownAbout]);

  useEffect(() => {
    if (shownAbout || full) return;
    const frame = frameRef.current;
    const reduced = holdsStill();
    if (!frame || reduced) {
      setFull(true);
      return;
    }
    // The rest of the dashboard is low-priority work: the ticker's slide-in and input go first.
    const done = () => startTransition(() => setFull(true));
    const onEnd = (e: TransitionEvent) => {
      if (e.target === frame && e.propertyName === "transform") done();
    };
    frame.addEventListener("transitionend", onEnd);
    const fallback = window.setTimeout(done, MOVE_IN_FALLBACK_MS);
    return () => {
      frame.removeEventListener("transitionend", onEnd);
      window.clearTimeout(fallback);
    };
  }, [shownAbout, full]);

  return (
    <div
      ref={hostRef}
      className={cn(
        "page-flush",
        styles.host,
        shownAbout ? styles.modeAbout : styles.modeDashboard,
        !full && styles.foldOnly,
        leaving && styles.leaving
      )}
      data-about={inWindows ? "window" : undefined}
      style={previewHeight == null ? undefined : ({ "--about-preview-height": `${previewHeight}px` } as CSSProperties)}
    >
      {/* One sheet of text on a phone, scrolling over the pinned preview; on desktop the wrapper has
          no box and its two sections sit on the page's grid. */}
      <div className={styles.text} data-track-section="about">
        <section className={styles.intro} aria-labelledby="demo-about-title" {...inertWhen(!about)}>
          <h1 id="demo-about-title" className={styles.title}>
            {/* Drawn as the logo, the name stays in the heading's text for a screen reader. As text the
                title is one run (the name's own node would be shaped apart from the words). */}
            {brandInHeading === "logo" ? (
              <Trans i18nKey="demo.about.title" components={{ brand: <span className={styles.titleLogo} /> }} />
            ) : (
              t("demo.about.title").replace(/<\/?brand>/g, "")
            )}
          </h1>
          <p className={styles.lead}>{t("demo.about.lead")}</p>
          <blockquote className={styles.why}>
            <p>{t("demo.about.why")}</p>
            <footer>{AUTHOR_NAME}</footer>
          </blockquote>
          <div className={styles.ctaRow}>
            <Link to={DASHBOARD_ALIAS_PATH} className={styles.cta} {...tapPress}>
              {t("demo.about.openDashboard")}
              <i aria-hidden="true" data-arrow="">→</i>
            </Link>
            <a href={DEMO_REPO_URL} target="_blank" rel="noreferrer" className={styles.ghost}>
              {t("demo.about.source")}
              <i aria-hidden="true" data-arrow="">↗</i>
            </a>
          </div>
          <p className={styles.responsive}>
            {t(tier === "m" ? "demo.about.responsiveOnMobile" : "demo.about.responsiveOnDesktop")}
          </p>
          <TryTheme i18nKey="demo.about.tryTheme" className={cn(styles.ghost, styles.tryTheme)} />

          <h2 className={styles.storyTitle}>
            {t("demo.about.storyTitle")} <span className={styles.storyTag}>{t("demo.about.storyTag")}</span>
          </h2>
          <ul className={styles.facts}>
            {STORY_ROWS.map((id) => (
              <FactRow key={id} k={`demo.about.story.${id}`} />
            ))}
          </ul>
          <details className={styles.more}>
            <summary data-track="tax-story">{t("demo.about.taxMore")}</summary>
            <ul className={styles.facts}>
              {TAX_ROWS.map((id) => (
                <FactRow key={id} k={`demo.about.tax.${id}`} />
              ))}
            </ul>
          </details>
        </section>

        {/* A window layout's preview: beside the text, or under it on a narrow page. */}
        {inWindows && shownAbout ? (
          <div ref={slotRef} className={styles.previewSlot} {...inertWhen(!about)}>
            <AboutPreviewWindow />
          </div>
        ) : null}

        {/* Under the hero, across the page: the posed preview scrolls under it. */}
        <section ref={howRef} className={styles.how} aria-labelledby="demo-about-what" {...inertWhen(!about)}>
          <AboutFeatures titleId="demo-about-what" />
          {/* The later sections as one block: a window layout gives it the whole width. */}
          <div className={styles.howRest}>
            <AboutArchitecture titleId="demo-about-how" />
            <p className={styles.links}>
              <a href={DEMO_REPO_URL} target="_blank" rel="noreferrer">
                {t("demo.about.source")}
              </a>
              <a href={`${DEMO_REPO_URL}/blob/main/docs/triage.md`} target="_blank" rel="noreferrer">
                {t("demo.about.triageDoc")}
              </a>
              <Link to="/privacy">{t("demo.tour.privacy")}</Link>
              <span>
                <Trans
                  i18nKey="demo.about.contact"
                  values={{ email: CONTACT_EMAIL }}
                  components={{ mail: <a href={`mailto:${CONTACT_EMAIL}`} /> }}
                />
              </span>
            </p>
          </div>
        </section>
      </div>

      {/* The pin holds the preview in place while About scrolls (sticky, zero height). */}
      <FrameMoveSnapshot mode={shownAbout} read={readMoveStart} onSwitch={noteMoveStart} />
      <div ref={pinRef} className={cn("page-grid", styles.pin)}>
        <div
          ref={frameRef}
          className={cn("page-grid page-root", styles.frame, !previewShown && styles.framePending, revealRises && "reveal-in")}
          {...inertWhen(about || !previewShown)}
        >
          <DashboardFoldContext.Provider value={fold}>
            <DashboardStripReadyContext.Provider value={markStripReady}>
              <ChartEntranceGateContext.Provider value={previewRevealed}>
                {/* Still a preview while it moves in: the flag only matters on the first draw, and
                    flipping it at the click would re-render the dashboard while the move starts. */}
                <DashboardAboutPreviewContext.Provider value={about || !full}>
                  <DashboardChromeHeldContext.Provider value={shownAbout}>{dashboard}</DashboardChromeHeldContext.Provider>
                </DashboardAboutPreviewContext.Provider>
              </ChartEntranceGateContext.Provider>
            </DashboardStripReadyContext.Provider>
          </DashboardFoldContext.Provider>
        </div>
        <div ref={scrimRef} className={styles.scrim} aria-hidden="true" />
      </div>
    </div>
  );
}
