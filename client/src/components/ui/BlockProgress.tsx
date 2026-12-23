/**
 * «Loading…» over a progress bar of blocks, for a pane that has nothing to show yet, where the
 * theme's `--loading-indicator` is `busy` (`dim`, the default, draws nothing: the surface dims,
 * `Loadable`). The bar fills block by block and starts again, three steps a second (the theme's
 * stylesheet, which also sets the busy pointer).
 */
import { useTranslation } from "../../i18n";
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";
import styles from "./BlockProgress.module.css";

export type LoadingIndicator = "dim" | "busy";
const loadingIndicator = themeStore((get: TraitReader): LoadingIndicator =>
  oneOf("--loading-indicator", get("--loading-indicator"), ["dim", "busy"])
);

/** `window`: a small raised box held over the middle of the screen, for a page with nothing on it. */
export function BlockProgress({ variant = "pane" }: { variant?: "pane" | "window" }) {
  const { t } = useTranslation();
  if (loadingIndicator.use() === "dim") return null;
  return (
    <div className={variant === "window" ? styles.window : styles.pane} data-block-progress={variant}>
      <span>{t("common.loading")}</span>
      <span className={styles.track} role="progressbar" aria-label={t("common.loading")}>
        <span className={styles.fill} data-block-fill="" />
      </span>
    </div>
  );
}
