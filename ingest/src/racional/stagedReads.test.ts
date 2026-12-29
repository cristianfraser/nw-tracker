import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { brokerMovementsKind } from "nw-tracker-contracts";
import { advanceRacionalCrawlCursor, readRacionalCrawlCursor } from "./crawlCursor.js";
import { archiveRacionalRead, decodeStagedRacionalReads, type DecodedRacionalRead, listStagedRacionalReads, racionalDaysToAskAgain, type StagedRacionalRead } from "./stagedReads.js";

function decodeOne(read: StagedRacionalRead): DecodedRacionalRead {
  const [decoded] = decodeStagedRacionalReads([read]);
  if (!decoded || "error" in decoded) throw new Error(decoded?.error ?? "no answer");
  return decoded;
}

describe("staged Racional reads", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  function tmp(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "racional-reads-"));
    dirs.push(d);
    return d;
  }
  const write = (dir: string, name: string, content: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(content));

  /** Rows exactly as the crawl stages them. */
  const buyRow = {
    title: "Compra VTSYN",
    amount: "US$850,24",
    day: "22/09",
    occurred_on: "2097-09-22",
    kind_class: "buy",
    movement_id: "uid_2097-09-22T16:17:43.885Z_797.01",
    detail: "Recibiste 1,61030303 acciones de Vitest Synth (VTSYN), a un valor de US$528,00 por acción.",
    detail_status: "opened",
  };
  const interestRow = { title: "Intereses", amount: "US$0,05", day: "21/09", occurred_on: "2097-09-21", kind_class: null };

  it("lists a crawl's reads by stamp, oldest first, and decodes them into a valid payload", () => {
    const dir = tmp();
    write(dir, "movements-2097-09-23T01-02-38.json", [buyRow, interestRow]);
    write(dir, "movements-2097-09-22T01-00-00.json", [interestRow]);
    write(dir, "api-calls-2097-09-23T01-02-38.json", []);

    const reads = listStagedRacionalReads(dir);
    expect(reads.map((r) => [r.stamp, r.read_at])).toEqual([
      ["2097-09-22T01-00-00", "2097-09-22T01:00:00.000Z"],
      ["2097-09-23T01-02-38", "2097-09-23T01:02:38.000Z"],
    ]);
    const decoded = decodeOne(reads[1]!);
    expect(decoded.first_row_key).toBe("2097-09-22|buy|US$850,24");
    expect(decoded.movements[0]).toMatchObject({ kind: "buy", ticker: "VTSYN", units: "1.61030303", amount: 850.24 });
    // The decoded read is exactly what the contract accepts.
    const parsed = brokerMovementsKind.payload.safeParse({
      broker: "racional",
      read_at: reads[1]!.read_at,
      movements: decoded.movements,
    });
    expect(parsed.error).toBeUndefined();

    expect(archiveRacionalRead(reads[1]!, dir).sort()).toEqual([
      "api-calls-2097-09-23T01-02-38.json",
      "movements-2097-09-23T01-02-38.json",
    ]);
    expect(listStagedRacionalReads(dir).map((r) => r.stamp)).toEqual(["2097-09-22T01-00-00"]);
  });

  it("decodes a liquidation row to its sells and caja, keyed without the row's state", () => {
    const dir = tmp();
    const retiroRow = {
      title: "Retiro",
      amount: "$2.640.000",
      day: "12/03",
      occurred_on: "2097-03-12",
      kind_class: "pending-withdrawal",
      status: "pending",
      movement_id: null,
      detail:
        "Retiraste $2.640.000 de tu portafolio IPSA.\nProgreso\nVenta de activos\nCompletada\n13/03/97 15:31\n" +
        "Montos vendidos\nETF IPSA Chile\nVTIPSA\n$1.300\n$2.600.000\n2.000 acciones\n" +
        "Además, se retiraron $40.000 de lo que tenías de caja.",
      detail_status: "opened",
    };
    write(dir, "movements-2097-03-13T01-00-00.json", [retiroRow, interestRow]);
    const [read] = listStagedRacionalReads(dir);
    const decoded = decodeOne(read!);
    expect(decoded.first_row_key).toBe("2097-03-12|withdrawal|$2.640.000");
    expect(decoded.movements.map((m) => [m.kind, m.ticker, m.amount, m.units])).toEqual([
      ["sell", "VTIPSA", 2600000, "2000"],
      ["portfolio_cash_withdrawal", null, 40000, null],
      ["interest", null, 0.05, null],
    ]);
    const parsed = brokerMovementsKind.payload.safeParse({
      broker: "racional",
      read_at: read!.read_at,
      movements: decoded.movements,
    });
    expect(parsed.error).toBeUndefined();
  });

  const odd = { title: "Algo Nuevo", amount: "US$1,00", day: "24/09", occurred_on: "2097-09-24" };

  it("names a row that does not decode and sends the others; a list of none that does is refused", () => {
    const dir = tmp();
    write(dir, "movements-2097-09-24T01-00-00.json", [odd, interestRow]);
    write(dir, "movements-2097-09-25T01-00-00.json", [odd]);
    write(dir, "movements-2097-09-26T01-00-00.json", [{ ...odd, occurred_on: null }, interestRow]);
    const [some, none, dayless] = decodeStagedRacionalReads(listStagedRacionalReads(dir));
    expect(some).toMatchObject({ unread: [{ occurred_on: "2097-09-24", title: "Algo Nuevo", reason: expect.stringMatching(/Unmapped Racional movement kind/) as string }], answered_days: [] });
    expect((some as DecodedRacionalRead).movements.map((m) => m.kind)).toEqual(["interest"]);
    expect(none).toEqual({ error: expect.stringMatching(/Unmapped Racional movement kind "Algo Nuevo"/) as string });
    expect(dayless).toEqual({ error: expect.stringMatching(/neither a date nor a movement id/) as string });
  });

  describe("a day with a row that was not opened", () => {
    const retiro = { title: "Retiro", amount: "$2.640.000", day: "12/03", occurred_on: "2097-03-12", kind_class: "pending-withdrawal", detail_status: "unopened", detail_error: "not found" };
    const opened = {
      ...retiro,
      kind_class: "withdrawal",
      detail_status: "opened",
      detail_error: null,
      liquidation: { positions: [{ ticker: "VTIPSA", price: 1300, amount: 2_600_000, units: "2000" }], caja_amount: 41_000, sale_day: "2097-03-14" },
    };
    const sameDay = { ...interestRow, day: "12/03", occurred_on: "2097-03-12" };
    const decode = (older: unknown[], newer: unknown[]) => {
      const dir = tmp();
      write(dir, "movements-2097-03-13T01-00-00.json", older);
      write(dir, "movements-2097-03-15T01-00-00.json", newer);
      return decodeStagedRacionalReads(listStagedRacionalReads(dir)) as DecodedRacionalRead[];
    };

    it("is left whole to the later read that lists its rows opened", () => {
      const [older, newer] = decode([retiro, sameDay, interestRow], [interestRow, opened, sameDay]);
      expect(older).toMatchObject({ answered_days: ["2097-03-12"], unread: [] });
      expect(older!.movements.map((m) => m.occurred_on)).toEqual(["2097-09-21"]);
      expect(newer!.movements).toHaveLength(4);
    });

    it.each([
      { why: "the later read did not open it either", newer: [retiro, sameDay] },
      { why: "the later read lacks another row of the day", newer: [opened] },
      { why: "the day lists the row twice and the later read once", older: [retiro, retiro], newer: [opened, sameDay] },
    ])("stays in its own read when $why", ({ older, newer }) => {
      const [first] = decode(older ?? [retiro, sameDay], newer);
      expect(first!.answered_days).toEqual([]);
      expect(first!.movements.some((m) => m.incomplete != null)).toBe(true);
    });
  });

  describe("a day asked for again below the cursor", () => {
    const pending = { title: "Retiro", amount: "$2.640.000", day: "12/03", occurred_on: "2097-03-12", kind_class: "pending-withdrawal", detail_status: "unopened", detail_error: "not found" };
    const settled = { ...pending, amount: "$2.632.000", kind_class: "withdrawal", detail_status: "opened", detail_error: null, liquidation: null, asked_again: true };
    const staged = (older: unknown[], newer?: unknown[]) => {
      const dir = tmp();
      write(dir, "movements-2097-03-13T01-00-00.json", older);
      if (newer) write(dir, "movements-2097-03-20T01-00-00.json", newer);
      return dir;
    };
    const decode = (dir: string) => decodeStagedRacionalReads(listStagedRacionalReads(dir)) as DecodedRacionalRead[];

    it("is each day no staged read has whole", () => {
      expect([...racionalDaysToAskAgain(staged([pending, odd, interestRow]))].sort()).toEqual(["2097-03-12", "2097-09-24"]);
      expect(racionalDaysToAskAgain(staged([pending], [settled])).size).toBe(0);
    });

    it("answers a pending row the site now states under its final amount, and never moves the cursor", () => {
      const [older, newer] = decode(staged([pending], [settled]));
      expect(older).toMatchObject({ answered_days: ["2097-03-12"], movements: [] });
      expect(newer).toMatchObject({ first_row_key: null });
      expect(newer!.movements).toHaveLength(1);
    });

    it("stays answered once the read that has it whole was applied, while another day still waits", () => {
      const dir = staged([pending, { ...pending, amount: "$5.000", day: "10/03", occurred_on: "2097-03-10" }], [settled]);
      archiveRacionalRead(listStagedRacionalReads(dir)[1]!, dir);
      expect([...racionalDaysToAskAgain(dir)]).toEqual(["2097-03-10"]);
    });

    it("does not answer a settled row that is gone, nor a pending one by rows that were not asked for again", () => {
      expect(decode(staged([{ ...pending, kind_class: "withdrawal" }], [settled]))[0]!.answered_days).toEqual([]);
      expect(decode(staged([pending], [{ ...settled, asked_again: undefined }]))[0]!.answered_days).toEqual([]);
    });
  });

  it("moves the crawl cursor forward only", () => {
    const file = path.join(tmp(), "cursor.json");
    expect(readRacionalCrawlCursor(file)).toBeNull();
    expect(advanceRacionalCrawlCursor({ last_row_key: "k2", read_file: "movements-2097-09-23T01-02-38.json" }, "t1", file)).toBe(true);
    expect(advanceRacionalCrawlCursor({ last_row_key: "k1", read_file: "movements-2097-09-22T01-00-00.json" }, "t2", file)).toBe(false);
    expect(advanceRacionalCrawlCursor({ last_row_key: "k2", read_file: "movements-2097-09-23T01-02-38.json" }, "t3", file)).toBe(false);
    expect(readRacionalCrawlCursor(file)).toEqual({ last_row_key: "k2", read_file: "movements-2097-09-23T01-02-38.json", updated_at: "t1" });
  });
});
