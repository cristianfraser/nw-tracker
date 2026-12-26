import { describe, expect, it } from "vitest";
import type { CapturedDocument } from "./capture.js";
import { selectDocuments, shuffledBatches } from "./selection.js";

const doc = (kind: string, day: string | null): CapturedDocument => ({ kind, fetchedBy: null, day, from: `${kind}/${day}`, to: `${kind}/${day}` });
const months = (kind: string, fromYear: number, toYear: number) =>
  Array.from({ length: (toYear - fromYear + 1) * 12 }, (_, i) => doc(kind, `${fromYear + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-15`));
const TODAY = "2026-06-30";

describe("selectDocuments", () => {
  it("drops what is dated before the month, never an undated document or a public one", () => {
    const docs = [doc("cartola", "2024-12-31"), doc("cartola", "2025-01-01"), doc("cartola", null), doc("payroll-parameters", "2020-01-31")];
    expect(selectDocuments(docs, { dropBefore: "2025-01" }, TODAY)).toEqual(docs.slice(1));
  });

  it("loses whole old months, each kind its own, the same for one seed", () => {
    const docs = [...months("cartola", 2016, 2025), ...months("statement", 2016, 2025)];
    const gaps = { seed: 7, olderThanYears: 3 };
    const kept = selectDocuments(docs, { gaps }, TODAY);
    const lost = docs.filter((d) => !kept.includes(d));
    expect(selectDocuments(docs, { gaps }, TODAY)).toEqual(kept);
    expect(lost.length).toBeGreaterThan(20);
    expect(lost.length).toBeLessThan(100);
    expect(lost.every((d) => d.day! < "2023-06-30")).toBe(true);
    const lostOf = (kind: string) => lost.filter((d) => d.kind === kind).map((d) => d.day);
    expect(lostOf("cartola")).not.toEqual(lostOf("statement"));
  });
});

describe("shuffledBatches", () => {
  it("puts every document in one arrival, the public ones in the first", () => {
    const docs = [...months("cartola", 2024, 2025), doc("payroll-parameters", "2024-01-31")];
    const batches = shuffledBatches(docs, 3, 3);
    expect(batches).toHaveLength(3);
    expect(batches.flat()).toHaveLength(docs.length);
    expect(new Set(batches.flat())).toEqual(new Set(docs));
    expect(batches[0]).toContain(docs.at(-1));
    expect(shuffledBatches(docs, 3, 3)).toEqual(batches);
    expect(shuffledBatches(docs, 4, 3)).not.toEqual(batches);
  });

  it("keeps in one arrival the documents that go together", () => {
    const docs = months("reading", 2020, 2025).flatMap((d) => [d, { ...d, to: `${d.to}-certificate` }]).map((d) => ({ ...d, together: `site ${d.day}` }));
    const batches = shuffledBatches(docs, 3, 3);
    expect(batches).toHaveLength(3);
    for (const b of batches) for (const d of b) expect(b.filter((o) => o.together === d.together)).toHaveLength(2);
  });
});
