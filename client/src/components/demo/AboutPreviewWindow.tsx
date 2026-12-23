import { useEffect, useRef, useState } from "react";
import { ABOUT_PREVIEW_FRAME_NAME, ABOUT_PREVIEW_READY } from "../../aboutPreviewFrame";
import { cn } from "../../cn";
import { DASHBOARD_ALIAS_PATH } from "../../dashboardPath";
import { useTranslation } from "../../i18n";
import appIcon from "../../assets/win95/v2-bars-16.png";
import styles from "./AboutPreviewWindow.module.css";

/** How long after its document loaded a preview that never reports ready is shown as it is. */
const SHOW_ANYWAY_MS = 8000;

/** The title bar's three glyphs, drawn only: the window neither moves nor closes. */
const TITLE_GLYPHS = ["M1 7h6v2H1z", "M0 0h9v9H0zM1 2v6h7V2z", "M0 1h2l2.5 2L7 1h2L5.5 4.5 9 8H7L4.5 6 2 8H0l3.5-3.5z"];

/** The About page's window-layout preview: the live dashboard, at a phone's width, in a window. */
export function AboutPreviewWindow() {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The white field stands empty until the framed dashboard has its numbers.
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
        <span className={styles.buttons} aria-hidden="true">
          {TITLE_GLYPHS.map((d) => (
            <span key={d} className={styles.button}>
              <svg viewBox="0 0 9 9" width={9} height={9} shapeRendering="crispEdges">
                <path fillRule="evenodd" d={d} />
              </svg>
            </span>
          ))}
        </span>
      </div>
      <div className={styles.field}>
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
