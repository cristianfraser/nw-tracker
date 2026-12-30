import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnswerNotKeptError } from "./paths.js";
import { pruneReadings, RawReading, readingInstant, readThroughFile, storedReadings, type Ask, type ReadingKind } from "./rawReadings.js";

const KIND: ReadingKind = { source: "vitest-site", kind: "balance", keep: "all" };

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-readings-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const names = () => fs.readdirSync(path.join(root, "vitest-site-readings")).sort();
const keep = (kind: ReadingKind, iso: string, body: unknown = {}) => RawReading.live(kind, new Date(iso)).store("ask", {}, body);
const notAsked = () => Promise.reject(new Error("the site was asked"));

/** Two pages, the way a paged list is read. */
const bothPages = async (ask: Ask) => [
  await ask("list", { offset: 0 }, () => Promise.resolve({ rows: [1.5, "é"] })),
  await ask("list", { offset: 1 }, () => Promise.resolve({ rows: [] })),
];

describe("readThroughFile", () => {
  it("keeps every reading of one millisecond, the later ones later by name", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-05-01T10:00:00.000Z") });
    try {
      for (let n = 1; n <= 11; n++) await readThroughFile(KIND, false, (ask) => ask("list", {}, () => Promise.resolve({ n })));
      const later = new Date("2031-05-01T10:00:00.001Z");
      vi.setSystemTime(later);
      await readThroughFile(KIND, false, (ask) => ask("list", {}, () => Promise.resolve({ n: 12 })));
    } finally {
      vi.useRealTimers();
    }
    expect([...storedReadings(KIND)].map((r) => r.all("list")[0])).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => ({ n })));
    expect(names().map((name) => readingInstant(name)?.getTime())).not.toContain(undefined);
    pruneReadings({ ...KIND, keep: "daily" }, new Date("2031-05-02T00:00:00.000Z"));
    expect([...storedReadings(KIND)].map((r) => r.all("list")[0])).toEqual([{ n: 12 }]);
  });

  it("reads the same from the site and from the file it left", async () => {
    const live = await readThroughFile(KIND, false, bothPages);
    expect(live?.value).toEqual([{ rows: [1.5, "é"] }, { rows: [] }]);
    const stored = await readThroughFile(KIND, true, async (ask) => [await ask("list", { offset: 0 }, notAsked), await ask("list", { offset: 1 }, notAsked)]);
    expect(stored).toEqual(live);
  });

  it("has the answer on disk before the parser sees it, and a parser that throws leaves it there", async () => {
    const crash = async (ask: Ask) => {
      await ask("list", {}, () => Promise.resolve({ odd: true }));
      expect(names()).toHaveLength(1);
      throw new Error("changed shape");
    };
    await expect(readThroughFile(KIND, false, crash)).rejects.toThrow("changed shape");
    expect((await readThroughFile(KIND, true, (ask) => ask("list", {}, notAsked)))?.value).toEqual({ odd: true });
  });

  it("goes back to an older file when the newest was cut short, and says nothing is kept when none is whole", async () => {
    expect(await readThroughFile(KIND, true, bothPages)).toBeNull();
    const whole = RawReading.live(KIND, new Date("2031-05-01T10:00:00.000Z"));
    whole.store("list", { offset: 0 }, "first");
    whole.store("list", { offset: 1 }, "second");
    const cut = RawReading.live(KIND, new Date("2031-05-02T10:00:00.000Z"));
    cut.store("list", { offset: 0 }, "newer");
    // The process ended while it wrote the second answer.
    fs.appendFileSync(cut.file, '{"request":"list","variables":{"offs');
    expect(await readThroughFile(KIND, true, bothPages)).toEqual({ value: ["first", "second"], read_at: "2031-05-01T10:00:00.000Z" });
  });

  it("does not read past an answer that no longer parses", async () => {
    keep(KIND, "2031-05-01T10:00:00.000Z");
    keep(KIND, "2031-05-02T10:00:00.000Z");
    let tried = 0;
    await expect(readThroughFile(KIND, true, () => Promise.reject(new Error(`changed shape ${(tried += 1)}`)))).rejects.toThrow("changed shape 1");
  });

  it("keeps apart two kinds of which one's name opens the other's", () => {
    keep(KIND, "2031-05-01T10:00:00.000Z", "own");
    keep({ ...KIND, kind: "balance-pesos" }, "2031-05-02T10:00:00.000Z", "other");
    expect([...storedReadings(KIND)].flatMap((r) => r.all("ask"))).toEqual(["own"]);
  });
});

describe("a reading's file", () => {
  const file = () => path.join(root, "vitest-site-readings", names()[0]!);

  it("is its owner's alone, and holds no token and no link of a body", () => {
    const reading = RawReading.live(KIND, new Date("2031-05-01T10:00:00.000Z"));
    const got = reading.store("ask", {}, { saldo: 5, accessToken: "secret-a", sessionId: 'secret-b"secret-e', ver: "https://site.test/doc?sig=secret-c", nota: "Bearer secret-d-0123456789" });
    expect(got).toMatchObject({ saldo: 5, ver: "https://site.test/doc" });
    expect(fs.readFileSync(file(), "utf8")).not.toContain("secret-");
    expect([fs.statSync(file()).mode & 0o777, fs.statSync(path.dirname(file())).mode & 0o777]).toEqual([0o600, 0o700]);
    expect(names()).toHaveLength(1);
  });

  it("fails the read when it cannot be written, and takes no answer after that", async () => {
    let parsed = false;
    fs.writeFileSync(path.join(root, "vitest-site-readings"), "a file where the folder goes");
    const read = readThroughFile(KIND, false, async (ask) => {
      await ask("one", {}, () => Promise.resolve(1));
      parsed = true;
    });
    await expect(read).rejects.toThrow(AnswerNotKeptError);
    expect(parsed).toBe(false);
    fs.rmSync(path.join(root, "vitest-site-readings"));

    const reading = RawReading.live(KIND, new Date("2031-05-01T10:00:00.000Z"));
    reading.store("one", {}, 1);
    fs.chmodSync(reading.file, 0o400);
    expect(() => reading.store("two", {}, 2)).toThrow(AnswerNotKeptError);
    fs.chmodSync(reading.file, 0o600);
    expect(() => reading.store("three", {}, 3)).toThrow(AnswerNotKeptError);
    expect(RawReading.fromFile(reading.file).all("three")).toEqual([]);
  });
});

describe("pruneReadings", () => {
  const NOW = new Date("2031-05-31T12:00:00.000Z");
  const DAYS = ["2031-02-03", "2031-02-20", "2031-05-30", "2031-05-31"];
  const keepAll = (kind: ReadingKind) => DAYS.forEach((d) => ["08", "20"].forEach((h) => keep(kind, `${d}T${h}:00:00.000Z`)));

  it("leaves the newest of each day for a month, then of each month", () => {
    const daily: ReadingKind = { ...KIND, keep: "daily" };
    keepAll(daily);
    pruneReadings(daily, NOW);
    expect(names()).toEqual(["2031-02-20", "2031-05-30", "2031-05-31"].map((d) => `balance-${d}T20-00-00-000Z.jsonl`));
  });

  it("leaves so many files, or all", () => {
    keepAll(KIND);
    pruneReadings(KIND, NOW);
    expect(names()).toHaveLength(8);
    pruneReadings({ ...KIND, keep: { newest: 2 } }, NOW);
    expect(names()).toEqual(["08", "20"].map((h) => `balance-2031-05-31T${h}-00-00-000Z.jsonl`));
  });
});
