import { describe, expect, it, vi } from "vitest";
import { sweepRetiredStorage } from "./retiredStorage";

function fakeStorage(initial: Record<string, string>) {
  const m = new Map(Object.entries(initial));
  return {
    m,
    stub: {
      get length() {
        return m.size;
      },
      key: (i: number) => [...m.keys()][i] ?? null,
      removeItem: (k: string) => void m.delete(k),
    },
  };
}

describe("sweepRetiredStorage", () => {
  it("removes retired keys and every stored payload, keeps other keys", () => {
    const { m, stub } = fakeStorage({
      "nw-tracker.language": "es",
      "nw-tracker.timeRange": "x",
      "nw:cache:nav_strip:v3:clp": "{}",
      "nw:numberFlowMount:a": "1",
    });
    vi.stubGlobal("localStorage", stub);
    sweepRetiredStorage();
    expect([...m.keys()]).toEqual(["nw-tracker.language"]);
  });
});
