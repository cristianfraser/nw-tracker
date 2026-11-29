import type { ReactNode } from "react";
import { cn } from "../../cn";
import styles from "./TaxRows.module.css";

export type TaxFigure = {
  key: string;
  label: string;
  value: string;
  /** The value's colour: a difference in red, a zero difference quiet. */
  tone?: "bad" | "quiet";
  sub?: ReactNode;
};

/**
 * The return's result as figures: filed, draft, difference, settlement. Four across, two by two on a
 * phone. Every figure keeps its sub-line, blank when it has none, so the row is as tall while the
 * return loads (no subs yet) as once it is in.
 */
export function TaxFigures({ figures }: { figures: TaxFigure[] }) {
  return (
    <div className={styles.figuresFrame}>
      <dl className={styles.figures}>
      {figures.map((f) => (
        <div key={f.key} className={styles.figure}>
          <dt className={styles.figureLabel}>{f.label}</dt>
          <dd className={cn(styles.figureValue, f.tone && styles[f.tone])}>{f.value}</dd>
          <dd className={styles.figureSub} aria-hidden={f.sub == null || undefined}>
            {f.sub ?? "\u00a0"}
          </dd>
        </div>
      ))}
      </dl>
    </div>
  );
}

export type TaxFact = { key: string; label?: string; value: ReactNode; tone?: "bad" };

/**
 * What the return rests on, as short label / value facts on one wrapping line; a problem the year
 * has (unparsed payslip months) is a fact in red. `null` while the return loads: the line keeps its
 * height, blank, so the code list under it never moves when the facts arrive.
 */
export function TaxFacts({ facts }: { facts: TaxFact[] | null }) {
  if (facts == null) {
    return (
      <ul className={styles.facts} aria-hidden>
        <li>{"\u00a0"}</li>
      </ul>
    );
  }
  if (facts.length === 0) return null;
  return (
    <ul className={styles.facts}>
      {facts.map((f) => (
        <li key={f.key} className={f.tone ? styles[f.tone] : undefined}>
          {f.label ? `${f.label} ` : null}
          <b>{f.value}</b>
        </li>
      ))}
    </ul>
  );
}
