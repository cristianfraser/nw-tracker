/**
 * The page read beside the API answer (docs/ingest-diagnostics-plan.md §5.3).
 *
 * Where a fetcher takes a figure from an API answer and the page prints the same figure, the
 * fetcher also reads it from the page — as evidence only. It is never the data: nothing is sent
 * to the server from it and no check is satisfied by it. What it tells, when a run fails: the API
 * answer is missing and the page shows the figure (the site changed its call, or we miss it); both
 * are missing (the site is not serving it); both are there and differ.
 */

/** What the page said about one figure. */
export type PageReading =
  | { status: "read"; printed: string; value: number }
  /** The page has no such figure where the reader looks. */
  | { status: "not_found" }
  /** The figure's element is there and its text is not a number the reader knows. */
  | { status: "unreadable"; printed: string }
  /** No reader is written for this figure yet (none is written before a saved page shows where it is). */
  | { status: "no_selector" };

export type PageRead = {
  figure: string;
  api: number | "missing";
  page: PageReading;
  /** Both read: whether they are the same amount to the cent. Null when either side is missing. */
  agrees: boolean | null;
};

export function pageRead(figure: string, api: number | null, page: PageReading): PageRead {
  const agrees = api != null && page.status === "read" ? Math.round(api * 100) === Math.round(page.value * 100) : null;
  return { figure, api: api ?? "missing", page, agrees };
}

/** A reader that throws is `unreadable`: the read must never fail a run. */
export function safePageReads(read: () => PageRead[]): PageRead[] {
  try {
    return read();
  } catch (err) {
    return [{ figure: "(page read)", api: "missing", page: { status: "unreadable", printed: err instanceof Error ? (err.message.split("\n")[0] ?? "") : String(err) }, agrees: null }];
  }
}

/** One line per figure, for the run log. */
export function describePageRead(r: PageRead): string {
  const page = r.page.status === "read" ? `«${r.page.printed}»` : r.page.status === "unreadable" ? `unreadable «${r.page.printed}»` : r.page.status.replace("_", " ");
  const verdict = r.agrees == null ? "" : r.agrees ? " — agree" : " — DIFFER";
  return `${r.figure}: api ${r.api === "missing" ? "missing" : r.api} · page ${page}${verdict}`;
}

/** What a person should hear about: the two disagree, or the page shows what the API did not answer. */
export function pageReadNotices(site: string, reads: readonly PageRead[]): string[] {
  const notices: string[] = [];
  for (const r of reads) {
    if (r.agrees === false) notices.push(`${site} page read: ${describePageRead(r)}`);
    else if (r.api === "missing" && r.page.status === "read") notices.push(`${site} page read: the page shows ${r.figure} («${r.page.printed}») and the API did not answer it`);
  }
  return notices;
}
