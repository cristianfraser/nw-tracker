import type { ActivityRail, ActivityRailCell } from "nw-tracker-contracts/dto/sync";

/**
 * The linked rail of an activity list (docs/history/activity-timeline-plan.md §3): jobs that wait for one
 * another are joined by a bracket in a lane left of their status dots, the lines keeping their own
 * order. Pure: the caller names the lines (in display order), which line waits for which, and which
 * lines run.
 *
 * Linked lines form components (a link either way joins them). A component with two or more lines
 * gets a lane for its span: `start` on its first line, `end` on its last, `tap` on a member in
 * between and `pass` on a line it spans without holding. Components whose spans overlap take
 * separate lanes, assigned greedily by start (the first lane free by then); spans that do not
 * overlap share a lane. A bracket is `run` while a member runs, `wait` while one is queued, else
 * `done` (a finished deploy and the test gate it came from).
 */
export function activityRails(
  ids: readonly number[],
  links: readonly (readonly [upstream: number, downstream: number])[],
  running: ReadonlySet<number>,
  queued: ReadonlySet<number>
): { lanes: number; rails: ActivityRail[] } {
  const index = new Map(ids.map((id, i) => [id, i]));
  const parent = ids.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r] as number;
    return r;
  };
  for (const [a, b] of links) {
    const ia = index.get(a);
    const ib = index.get(b);
    // A link whose other end is not listed (cut, finished, or never listed) draws nothing.
    if (ia === undefined || ib === undefined || ia === ib) continue;
    parent[find(ia)] = find(ib);
  }
  const members = new Map<number, number[]>();
  ids.forEach((_, i) => {
    const r = find(i);
    const list = members.get(r);
    if (list) list.push(i);
    else members.set(r, [i]);
  });
  const spans = [...members.values()]
    .filter((m) => m.length >= 2)
    .map((m) => ({
      start: m[0] as number,
      end: m[m.length - 1] as number,
      held: new Set(m),
      tone: (m.some((i) => running.has(ids[i] as number))
        ? "run"
        : m.some((i) => queued.has(ids[i] as number))
          ? "wait"
          : "done") as ActivityRailCell["tone"],
      lane: 0,
    }))
    .sort((x, y) => x.start - y.start);
  const laneEnds: number[] = [];
  for (const s of spans) {
    const free = laneEnds.findIndex((end) => end < s.start);
    s.lane = free === -1 ? laneEnds.length : free;
    laneEnds[s.lane] = s.end;
  }
  const lanes = laneEnds.length;
  const rails: ActivityRail[] = ids.map((_, i) => {
    const cells: ActivityRail = Array.from({ length: lanes }, () => null);
    for (const s of spans) {
      if (i < s.start || i > s.end) continue;
      const shape = i === s.start ? "start" : i === s.end ? "end" : s.held.has(i) ? "tap" : "pass";
      cells[s.lane] = { shape, tone: s.tone };
    }
    return cells;
  });
  return { lanes, rails };
}
