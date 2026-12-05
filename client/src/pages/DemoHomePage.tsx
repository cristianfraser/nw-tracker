import { startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type HTMLAttributes, type RefObject } from "react";
import { ChartEntranceGateContext } from "../components/charts/chartEntrance";
import { Link, useLocation } from "react-router-dom";
import { Trans } from "react-i18next";
import { useTranslation } from "../i18n";
import { cn } from "../cn";
import { DashboardPage } from "./DashboardPage";
import {
  DashboardAboutPreviewContext,
  DashboardFoldContext,
  DashboardStripReadyContext,
  type DashboardFold,
} from "../dashboardFold";
import { DASHBOARD_ALIAS_PATH } from "../dashboardPath";
import { skipNextScrollRestore } from "../useScrollMemory";
import { DEMO_REPO_URL } from "../components/layout/DemoTour";
import { AboutArchitecture } from "../components/demo/AboutArchitecture";
import { AboutFeatures } from "../components/demo/AboutFeatures";
import { setDemoDashboardMovingIn } from "../demoTickerGate";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { useMarketTicker } from "../queries/hooks";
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
    const done = () => startTransition(() => setIdle(true));
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(done, { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(done, 300);
    return () => window.clearTimeout(id);
  }, [idle]);
  return idle;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** How far the device's tilt may lean the preview, each way (degrees), and how much of it counts. */
const DEVICE_TILT_MAX_DEG = 7;
const DEVICE_TILT_GAIN = 0.35;

type OrientationPermission = { requestPermission?: () => Promise<"granted" | "denied"> };

/**
 * While `active`, the device's tilt leans the About preview a little on top of its float: the
 * change from the pose the page first saw, written to the frame's `--about-gyro-x` / `-y` (read
 * by its transform; no React state, so nothing re-renders). Only where the browser reports an
 * orientation, never with reduced motion. iOS hands it out only after the visitor allows it, and
 * asks only from a tap: the first tap on the page asks once; declined, the preview just floats.
 */
function useDeviceTilt(frameRef: RefObject<HTMLDivElement | null>, active: boolean): void {
  // The cleanup below removes both listeners and stops a late permission answer from adding one.
  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup
  useEffect(() => {
    const frame = frameRef.current;
    if (!active || !frame || prefersReducedMotion() || typeof window.DeviceOrientationEvent === "undefined") return;
    let rest: { beta: number; gamma: number } | null = null;
    const clamp = (v: number) => Math.max(-DEVICE_TILT_MAX_DEG, Math.min(DEVICE_TILT_MAX_DEG, v));
    const onTilt = (e: DeviceOrientationEvent) => {
      if (e.beta == null || e.gamma == null) return;
      rest ??= { beta: e.beta, gamma: e.gamma };
      frame.style.setProperty("--about-gyro-x", `${clamp((rest.beta - e.beta) * DEVICE_TILT_GAIN).toFixed(2)}deg`);
      frame.style.setProperty("--about-gyro-y", `${clamp((e.gamma - rest.gamma) * DEVICE_TILT_GAIN).toFixed(2)}deg`);
    };
    // The permission answer can come after cleanup (the page moved on while the prompt was open):
    // then nothing may listen.
    let cancelled = false;
    const listen = () => {
      if (!cancelled) window.addEventListener("deviceorientation", onTilt);
    };
    const permission = window.DeviceOrientationEvent as unknown as OrientationPermission;
    const ask = () => {
      void permission
        .requestPermission?.()
        .then((answer) => {
          if (answer === "granted") listen();
        })
        .catch(() => {
          // Refused or unavailable: the preview keeps its own float.
        });
    };
    const needsAsking = typeof permission.requestPermission === "function";
    if (needsAsking) window.addEventListener("pointerup", ask, { once: true });
    else listen();
    return () => {
      cancelled = true;
      window.removeEventListener("pointerup", ask);
      window.removeEventListener("deviceorientation", onTilt);
      frame.style.removeProperty("--about-gyro-x");
      frame.style.removeProperty("--about-gyro-y");
    };
  }, [frameRef, active]);
}

/** Longest the move into place may take before the rest of the dashboard renders anyway. */
const MOVE_IN_FALLBACK_MS = 1200;

/** Longest the preview's fade-in may take before the net-worth lines draw in anyway (fade 0.45 s). */
const REVEAL_FADE_FALLBACK_MS = 700;

/** Space kept below the net-worth chart's legend when the About preview is cut there (px). */
const PREVIEW_BOTTOM_GAP_PX = 16;

/** An element's offset from the document top in layout pixels (transforms do not count). */
function layoutTop(el: HTMLElement): number {
  let top = 0;
  for (let e: HTMLElement | null = el; e; e = e.offsetParent as HTMLElement | null) top += e.offsetTop;
  return top;
}

/**
 * The About preview's height: the dashboard down to the end of its net-worth chart (legend
 * included), measured in the untransformed layout and kept current as the chart loads or resizes.
 */
function usePreviewHeight(frameRef: RefObject<HTMLDivElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);
  // The cleanup below disconnects both observers.
  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // The chart tile's size, and everything above it: the cards strip grows when its real numbers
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
      const tile = watch('[data-tile="net-worth-chart"]');
      if (!tile) return;
      setHeight(layoutTop(tile) + tile.offsetHeight - layoutTop(frame) + PREVIEW_BOTTOM_GAP_PX);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(frame);
    // The tile mounts with the dashboard's first render; watch for it until then.
    const mo = new MutationObserver(measure);
    mo.observe(frame, { childList: true, subtree: true });
    measure();
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [frameRef]);
  return height;
}

/** The side that is out of view takes no focus, clicks or reading. */
function inertWhen(off: boolean): HTMLAttributes<HTMLElement> {
  return off ? { inert: true, "aria-hidden": true } : {};
}

/**
 * The hosted demo's `/` (About) and `/dashboard`, as one page: the dashboard stays mounted for
 * both, drawn small and tilted beside the About text on `/` and in place on `/dashboard`. Going
 * from one to the other is a CSS transition on the same instance, so nothing reloads.
 */
export function DemoHomePage() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const about = pathname === "/";
  const frameRef = useRef<HTMLDivElement>(null);
  // Below-the-fold tiles render only once the dashboard has finished moving into place; a direct
  // load of /dashboard renders them at once. Coming back to About drops them again, so every move
  // in animates the first screen alone.
  const [full, setFull] = useState(!about);
  const previewHeight = usePreviewHeight(frameRef);
  useDeviceTilt(frameRef, about);
  // Leaving a scrolled About: the page stays in its About state (pinned preview, text fading out)
  // until it is back at the top, and only then is the preview released and moved in. Decided while
  // rendering the route change, so the dashboard state never reaches the screen first.
  const [leaving, setLeaving] = useState(false);
  const [lastAbout, setLastAbout] = useState(about);
  if (lastAbout !== about) {
    setLastAbout(about);
    setLeaving(!about && window.scrollY > 0 && !prefersReducedMotion());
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
      setRevealRises(revealRisesNow());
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
    if (!frame || prefersReducedMotion()) {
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
  const introRef = useRef<HTMLElement>(null);
  const [frameTop, setFrameTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const intro = introRef.current;
    if (!about || !intro) return;
    // The text column is never transformed: its on-screen top plus the scroll is its document offset.
    const measure = () => setFrameTop(Math.round(intro.getBoundingClientRect().top + window.scrollY));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(document.documentElement);
    return () => ro.disconnect();
  }, [about]);

  // Into the dashboard: it opens at the top. The scroll memory leaves this arrival alone (it would
  // restore an earlier /dashboard position mid-move). From a scrolled About the text fades out,
  // the page returns to the top behind it (the pinned preview stays where it is), and only then
  // does the preview leave its pin and move in.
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
    const toTop = window.setTimeout(() => {
      window.scrollTo({ top: 0 });
      setLeaving(false);
    }, INTRO_FADE_OUT_MS);
    return () => window.clearTimeout(toTop);
    // `leaving` is read once, on the commit that left About.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [about, pathname]);

  useEffect(() => {
    if (shownAbout || full) return;
    const frame = frameRef.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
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
      className={cn(
        styles.host,
        shownAbout ? styles.modeAbout : styles.modeDashboard,
        !full && styles.foldOnly,
        leaving && styles.leaving
      )}
      style={
        {
          ...(previewHeight == null ? {} : { "--about-preview-height": `${previewHeight}px` }),
          ...(frameTop == null ? {} : { "--about-frame-top": `${frameTop}px` }),
        } as CSSProperties
      }
    >
      <section ref={introRef} className={styles.intro} aria-labelledby="demo-about-title" {...inertWhen(!about)}>
        <h1 id="demo-about-title" className={styles.title}>
          {t("demo.about.title")}
        </h1>
        <p className={styles.lead}>{t("demo.about.lead")}</p>
        <blockquote className={styles.why}>
          <p>{t("demo.about.why")}</p>
          <footer>{AUTHOR_NAME}</footer>
        </blockquote>
        <div className={styles.ctaRow}>
          <Link to={DASHBOARD_ALIAS_PATH} className={styles.cta}>
            {t("demo.about.openDashboard")}
            <i aria-hidden="true">→</i>
          </Link>
          <a href={DEMO_REPO_URL} target="_blank" rel="noreferrer" className={styles.ghost}>
            {t("demo.about.source")}
            <i aria-hidden="true">↗</i>
          </a>
        </div>

        <h2 className={styles.storyTitle}>
          {t("demo.about.storyTitle")} <span className={styles.storyTag}>{t("demo.about.storyTag")}</span>
        </h2>
        <ul className={styles.facts}>
          {STORY_ROWS.map((id) => (
            <FactRow key={id} k={`demo.about.story.${id}`} />
          ))}
        </ul>
        <details className={styles.more}>
          <summary>{t("demo.about.taxMore")}</summary>
          <ul className={styles.facts}>
            {TAX_ROWS.map((id) => (
              <FactRow key={id} k={`demo.about.tax.${id}`} />
            ))}
          </ul>
        </details>
      </section>

      {/* The pin holds the preview in place while About scrolls (sticky, zero height). */}
      <div className={cn("page-grid", styles.pin)}>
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
                <DashboardAboutPreviewContext.Provider value={about || !full}>{dashboard}</DashboardAboutPreviewContext.Provider>
              </ChartEntranceGateContext.Provider>
            </DashboardStripReadyContext.Provider>
          </DashboardFoldContext.Provider>
        </div>
      </div>

      {/* Under the hero, across the page: it scrolls over the pinned preview. */}
      <section className={styles.how} aria-labelledby="demo-about-what" {...inertWhen(!about)}>
        <AboutFeatures titleId="demo-about-what" />
        <AboutArchitecture titleId="demo-about-how" />
        <p className={styles.links}>
          <a href={DEMO_REPO_URL} target="_blank" rel="noreferrer">
            {t("demo.about.source")}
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
      </section>
    </div>
  );
}
