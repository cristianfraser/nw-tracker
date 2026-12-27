import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { heldDocuments } from "./heldDocuments.js";

describe("old documents of an account not on file", () => {
  type Doc = { name: string; old: boolean };
  const a: Doc = { name: "a.json", old: true };
  const b: Doc = { name: "b.json", old: true };
  const recent: Doc = { name: "recent.json", old: false };

  it("are sent once per set of accounts, a recent one on every run", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-held-"));
    let accounts = "one";
    let asked = 0;
    const run = async (docs: Doc[], refused: Doc[]) => {
      const r = await heldDocuments(dir, docs, {
        name: (d) => d.name,
        isOld: (d) => d.old,
        accountsOnFile: async () => (asked++, { digest: accounts }),
      });
      r.record(refused.filter((d) => r.send.includes(d)));
      return { sent: r.send.map((d) => d.name), held: r.held.map((d) => d.name) };
    };
    // Nothing old: the server is not asked.
    expect(await run([recent], [recent])).toEqual({ sent: ["recent.json"], held: [] });
    expect(asked).toBe(0);
    expect(await run([a, recent], [a, recent])).toEqual({ sent: ["a.json", "recent.json"], held: [] });
    expect(await run([a, b, recent], [a, b, recent])).toEqual({ sent: ["b.json", "recent.json"], held: ["a.json"] });
    expect(await run([a, b], [a, b])).toEqual({ sent: [], held: ["a.json", "b.json"] });
    // An account was created: both are sent again, and the one that found no place is held again.
    accounts = "two";
    expect(await run([a, b], [b])).toEqual({ sent: ["a.json", "b.json"], held: [] });
    expect(await run([b], [b])).toEqual({ sent: [], held: ["b.json"] });
    expect(asked).toBe(5);
  });
});
