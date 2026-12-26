/**
 * Which documents a replay gets, and in how many arrivals: the holes a real history has, and an
 * order no fetcher would choose. Every choice follows a seed, so a run can be made again.
 */
import { seededRng } from "../replay/scrubEngine.js";
import { isPublicDocument, type CapturedDocument } from "./capture.js";

export type Selection = {
  /** `YYYY-MM`: nothing dated before this month. */
  dropBefore?: string;
  /** Months lost per kind of document, among those older than `olderThanYears`. */
  gaps?: { seed: number; olderThanYears: number };
};

/** One old month in this many is lost, for each kind on its own. */
const GAP_ONE_IN = 3;

export function selectDocuments(documents: readonly CapturedDocument[], s: Selection, today: string): CapturedDocument[] {
  const lost = new Set<string>();
  const monthOf = (d: CapturedDocument) => `${d.kind} ${d.day?.slice(0, 7)}`;
  if (s.gaps) {
    const rng = seededRng(s.gaps.seed);
    const oldest = `${Number(today.slice(0, 4)) - s.gaps.olderThanYears}${today.slice(4)}`;
    const old = documents.filter((d) => d.day !== null && d.day < oldest);
    for (const month of [...new Set(old.map(monthOf))].sort()) if (rng() * GAP_ONE_IN < 1) lost.add(month);
  }
  return documents.filter((d) => {
    if (d.day === null || isPublicDocument(d)) return true;
    return !(s.dropBefore !== undefined && d.day.slice(0, 7) < s.dropBefore) && !lost.has(monthOf(d));
  });
}

/** Each document in one of `count` arrivals, drawn by the seed, those that go together in one; the public facts in the first. */
export function shuffledBatches(documents: readonly CapturedDocument[], seed: number, count: number): CapturedDocument[][] {
  const rng = seededRng(seed);
  const batches: CapturedDocument[][] = Array.from({ length: count }, () => []);
  const drawn = new Map<string, number>();
  const arrivalOf = (d: CapturedDocument): number => {
    if (isPublicDocument(d)) return 0;
    const arrival = (d.together === undefined ? undefined : drawn.get(d.together)) ?? Math.floor(rng() * count);
    if (d.together !== undefined) drawn.set(d.together, arrival);
    return arrival;
  };
  for (const d of documents) batches[arrivalOf(d)]!.push(d);
  return batches.filter((b) => b.length > 0);
}
