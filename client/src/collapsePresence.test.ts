import { describe, expect, it } from "vitest";
import { nextPresence, settlePresence, type PresenceEntry } from "./collapsePresence";

const id = (s: string) => s;
const shape = (entries: PresenceEntry<string>[]) => entries.map((e) => `${e.key}:${e.state}`);

describe("nextPresence", () => {
  it("draws every item present on the first draw and whenever it does not animate", () => {
    expect(shape(nextPresence(null, ["a", "b"], id, true))).toEqual(["a:present", "b:present"]);
    const prev = nextPresence(null, ["a", "b"], id, true);
    expect(shape(nextPresence(prev, ["b", "c"], id, false))).toEqual(["b:present", "c:present"]);
  });

  it("keeps a departed row where it stood, leaving, and marks a new one entering", () => {
    const prev = nextPresence(null, ["a", "b", "c"], id, true);
    expect(shape(nextPresence(prev, ["a", "c", "d"], id, true))).toEqual([
      "a:present",
      "b:leaving",
      "c:present",
      "d:entering",
    ]);
  });

  it("keeps consecutive departed rows in their order, the first ones at the top", () => {
    const prev = nextPresence(null, ["a", "b", "c", "d"], id, true);
    expect(shape(nextPresence(prev, ["d"], id, true))).toEqual(["a:leaving", "b:leaving", "c:leaving", "d:present"]);
  });

  it("keeps the departed row's last item, so it can still be drawn", () => {
    const prev: PresenceEntry<{ k: string; v: number }>[] = [{ key: "a", item: { k: "a", v: 1 }, state: "present" }];
    expect(nextPresence(prev, [], (i) => i.k, true)).toEqual([{ key: "a", item: { k: "a", v: 1 }, state: "leaving" }]);
  });

  it("grows a row back that returns while leaving, and keeps an entering row entering", () => {
    const leaving = nextPresence(nextPresence(null, ["a", "b"], id, true), ["a"], id, true);
    expect(shape(nextPresence(leaving, ["a", "b"], id, true))).toEqual(["a:present", "b:entering"]);
    const entering = nextPresence(nextPresence(null, ["a"], id, true), ["a", "b"], id, true);
    expect(shape(nextPresence(entering, ["a", "b"], id, true))).toEqual(["a:present", "b:entering"]);
  });
});

describe("settlePresence", () => {
  it("drops a leaving row and makes an entering one present", () => {
    const entries = nextPresence(nextPresence(null, ["a", "b"], id, true), ["b", "c"], id, true);
    expect(shape(settlePresence(entries, "a"))).toEqual(["b:present", "c:entering"]);
    expect(shape(settlePresence(entries, "c"))).toEqual(["a:leaving", "b:present", "c:present"]);
  });
});
