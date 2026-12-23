import type { ReactNode } from "react";
import { DIALOG_PIXEL_COLORS, DIALOG_PIXEL_ICONS } from "../icons/dialogPixelIcons";
import { useIconSet } from "./iconSet";
import styles from "./DialogIcon.module.css";

/** What a message box is saying: the four icons Windows 95 put beside its text. */
export type DialogIconKind = "info" | "warning" | "error" | "question";

/** The line drawings, Lucide «info», «triangle-alert», «circle-x» and «circle-help». */
const LINE_PATHS: Record<DialogIconKind, string> = {
  info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01",
  warning: "M21.73 18l-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3zM12 9v4M12 17h.01",
  error: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM15 9l-6 6M9 9l6 6",
  question: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01",
};

/** One path a colour, a unit square a pixel. */
function pixelPaths(rows: readonly string[]): [color: string, d: string][] {
  return Object.entries(DIALOG_PIXEL_COLORS).map(([mark, color]) => [
    color,
    rows.flatMap((row, y) => [...row].flatMap((c, x) => (c === mark ? [`M${x} ${y}h1v1h-1z`] : []))).join(""),
  ]);
}

/** Decorative: the dialog's text says it. 32 by 32 screen pixels in either set. */
function DialogIcon({ kind }: { kind: DialogIconKind }) {
  const set = useIconSet();
  if (set === "pixel") {
    return (
      <svg className={styles.icon} width="32" height="32" viewBox="0 0 32 32" shapeRendering="crispEdges" aria-hidden="true" focusable="false" data-dialog-icon={kind}>
        {pixelPaths(DIALOG_PIXEL_ICONS[kind]).map(([color, d]) => (d ? <path key={color} fill={color} d={d} /> : null))}
      </svg>
    );
  }
  return (
    <svg
      className={`${styles.icon} ${styles[kind]}`}
      width="32"
      height="32"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-dialog-icon={kind}
    >
      <path d={LINE_PATHS[kind]} />
    </svg>
  );
}

/**
 * A message box's text with its icon at the left, top aligned; buttons go after it, under both.
 * With no `icon` the children are drawn as they are.
 */
export function MessageContent({ icon, children }: { icon?: DialogIconKind; children: ReactNode }) {
  if (icon == null) return children;
  return (
    <div className={styles.content}>
      <DialogIcon kind={icon} />
      <div className={styles.text} data-message-text="">
        {/* One box in the column, so inline children still run as one line of text. */}
        <div>{children}</div>
      </div>
    </div>
  );
}
