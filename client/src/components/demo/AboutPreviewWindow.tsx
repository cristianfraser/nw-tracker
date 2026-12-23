import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ABOUT_PREVIEW_FRAME_NAME, ABOUT_PREVIEW_READY } from "../../aboutPreviewFrame";
import { cn } from "../../cn";
import { DASHBOARD_ALIAS_PATH } from "../../dashboardPath";
import { useTranslation } from "../../i18n";
import appIcon from "../../assets/win95/v2-bars-16.png";
import styles from "./AboutPreviewWindow.module.css";

/** How long after its document loaded a preview that never reports ready is shown as it is. */
const SHOW_ANYWAY_MS = 8000;

/** The title bar's glyphs on a 9×9 grid. */
const MINIMIZE_GLYPH = "M1 7h6v2H1z";
const MAXIMIZE_GLYPH = "M0 0h9v9H0zM1 2v6h7V2z";
const CLOSE_GLYPH = "M0 1h2l2.5 2L7 1h2L5.5 4.5 9 8H7L4.5 6 2 8H0l3.5-3.5z";

function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 9 9" width={9} height={9} shapeRendering="crispEdges" aria-hidden="true">
      <path fillRule="evenodd" d={d} />
    </svg>
  );
}

/** A title button the window has no use for (it neither minimizes nor closes): drawn disabled, a
 * picture and not a control, so nothing focuses, presses or announces it. */
function DeadTitleButton({ d }: { d: string }) {
  return (
    <span className={cn(styles.button, styles.disabled)} aria-hidden="true">
      <Glyph d={d} />
    </span>
  );
}

/** The About page's window-layout preview: the live dashboard, at a phone's width, in a window. */
export function AboutPreviewWindow() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The field stands empty until the framed dashboard has its numbers.
  const [ready, setReady] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== frameRef.current?.contentWindow) return;
      if (e.data === ABOUT_PREVIEW_READY) setReady(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  // A dashboard that cannot load says so itself: show it rather than a white field for good.
  useEffect(() => {
    if (!loaded || ready) return;
    const timer = window.setTimeout(() => setReady(true), SHOW_ANYWAY_MS);
    return () => window.clearTimeout(timer);
  }, [loaded, ready]);
  const title = t("demo.about.previewTitle");
  return (
    <section className={styles.window} aria-label={title}>
      <div className={styles.titleBar}>
        <img className={styles.icon} src={appIcon} alt="" width={16} height={16} />
        <span className={styles.title}>{title}</span>
        <span className={styles.buttons}>
          <DeadTitleButton d={MINIMIZE_GLYPH} />
          {/* Maximize is the page's «Open the dashboard» link by another name: the same route. */}
          <button
            type="button"
            className={styles.button}
            data-track="about-maximize"
            aria-label={t("demo.about.openDashboard")}
            onClick={() => navigate(DASHBOARD_ALIAS_PATH)}
          >
            <Glyph d={MAXIMIZE_GLYPH} />
          </button>
          <DeadTitleButton d={CLOSE_GLYPH} />
        </span>
      </div>
      <div className={cn(styles.field, !ready && styles.loading)}>
        <iframe
          ref={frameRef}
          className={cn(styles.frame, !ready && styles.pending)}
          name={ABOUT_PREVIEW_FRAME_NAME}
          src={DASHBOARD_ALIAS_PATH}
          title={t("demo.about.previewFrame")}
          onLoad={() => setLoaded(true)}
        />
      </div>
    </section>
  );
}
