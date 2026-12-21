import type { ReactNode } from "react";
import { cn } from "../../cn";
import { loadableClass } from "../ui/Loadable";
import styles from "./PageTitleRow.module.css";

const BLANK = "\u00A0";

/**
 * The head of every page: the title, its main figure on the same line (`PageTitleValue`, then
 * quieter ones), an optional line under both and an optional block at the right edge. The one
 * place a page's `h1` is drawn, so titles and balances share their size and place.
 *
 * An empty title (the name is not known yet — first-ever visit, no nav tree) still takes the
 * height of a real one, so the layout does not jump when the name lands.
 */
export function PageTitleRow({
  title,
  figures,
  sub,
  aside,
  loading = false,
  className,
}: {
  title: string;
  figures?: ReactNode;
  /** The line under the title (what is counted, a price, a date). */
  sub?: ReactNode;
  /** At the right edge, under the title when there is no room beside it. */
  aside?: ReactNode;
  /** Held or pending figures dim (the title does not). */
  loading?: boolean;
  className?: string;
}) {
  return (
    <header className={cn(styles.root, className)}>
      <div className={styles.block}>
        <div className={styles.line}>
          <h1 className={styles.title} aria-hidden={title ? undefined : true}>
            {title || BLANK}
          </h1>
          {figures != null ? <span className={loadableClass(loading, styles.figures)}>{figures}</span> : null}
        </div>
        {sub != null ? <div className={loadableClass(loading, styles.sub)}>{sub}</div> : null}
      </div>
      {aside}
    </header>
  );
}

/** The page's main figure, beside its title. */
export function PageTitleValue({ children }: { children: ReactNode }) {
  return <span className={cn("mono", styles.value)}>{children}</span>;
}

/** A quieter figure after the main one (the same value in another currency). */
export function PageTitleSecondary({ children, loading = false }: { children: ReactNode; loading?: boolean }) {
  return <span className={loadableClass(loading, cn("mono", styles.secondary))}>{children}</span>;
}
