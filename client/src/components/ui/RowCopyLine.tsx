import styles from "./RowCopyLine.module.css";

/** A row's values in a fixed order (date, name, value, type, then the rest); an absent one is left out. */
export type RowCopyParts = readonly (string | number | null | undefined)[];

/**
 * The line's text: the parts joined by a tab, so a paste into a spreadsheet fills one cell each and
 * into a chat reads as one spaced line. Names hold « · » themselves, so it cannot separate them.
 */
export function rowCopyText(parts: RowCopyParts): string {
  return parts
    .filter((p) => p != null && p !== "")
    .map((p) => String(p).replace(/[\t\n\r]+/g, " "))
    .join("\t");
}

/**
 * The first line of an opened row: the row's values as plain text to select and copy, since the row
 * itself takes no selection (`[data-row-click]`, `styles/base.css`). One click selects all of it.
 * The caller formats the parts in its own render, as it does its cells: nothing is kept.
 */
export function RowCopyLine({ parts }: { parts: RowCopyParts }) {
  return <p className={styles.line}>{rowCopyText(parts)}</p>;
}
