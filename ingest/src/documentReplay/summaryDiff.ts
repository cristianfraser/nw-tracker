/** What differs between two replay summaries: one line per count that is not the same in both. */
export type ReplaySummary = Record<string, unknown>;

/** Facts of the run itself, not of what it imported. */
const NOT_COMPARED: ReadonlySet<string> = new Set(["run"]);

function counts(value: unknown, at: string, out: Map<string, number>): void {
  if (typeof value === "number") out.set(at, value);
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) if (at !== "" || !NOT_COMPARED.has(k)) counts(v, at === "" ? k : `${at} › ${k}`, out);
  }
}

export function summaryDiff(a: ReplaySummary, b: ReplaySummary): string[] {
  const left = new Map<string, number>();
  const right = new Map<string, number>();
  counts(a, "", left);
  counts(b, "", right);
  // A section one side does not have (a database summarised without its run) is not a difference.
  const sections = (m: Map<string, number>, s: ReplaySummary) => new Set([...[...m.keys()].map((k) => k.split(" › ")[0]!), ...Object.keys(s)]);
  const [inLeft, inRight] = [sections(left, a), sections(right, b)];
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter((k) => inLeft.has(k.split(" › ")[0]!) && inRight.has(k.split(" › ")[0]!))
    .flatMap((k) => {
      const [x, y] = [left.get(k) ?? 0, right.get(k) ?? 0];
      return x === y ? [] : [`${k}: ${x} → ${y} (${y > x ? "+" : ""}${y - x}${x > 0 ? `, ${(((y - x) / x) * 100).toFixed(1)} %` : ""})`];
    });
}

export function summaryText(value: unknown, indent = ""): string {
  if (Array.isArray(value)) return value.map((v) => `${indent}- ${String(v)}\n`).join("");
  return Object.entries(value as ReplaySummary)
    .map(([k, v]) => (v !== null && typeof v === "object" ? `${indent}${k}:\n${summaryText(v, `${indent}  `)}` : `${indent}${k}: ${String(v)}\n`))
    .join("");
}
