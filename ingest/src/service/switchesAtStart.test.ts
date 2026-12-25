import { describe, expect, it } from "vitest";
import { IngestConnectionError, IngestRequestError, SOURCE_IDS, type SourceSwitches, type SourceSwitchesReport } from "nw-tracker-contracts";
import { reportSwitchesAtStart } from "./switchesAtStart.js";

const only = (on: (typeof SOURCE_IDS)[number]): SourceSwitchesReport => ({
  source_switches: Object.fromEntries(SOURCE_IDS.map((s) => [s, s === on])) as SourceSwitches,
});
const down = () => new IngestConnectionError("http://127.0.0.1:1", "ECONNREFUSED", 1, 0, null);

describe("reportSwitchesAtStart", () => {
  it("tries until the server answers, reading the switches again each time, and logs the wait once", async () => {
    const answers: (Error | null)[] = [down(), new IngestRequestError(503, null, "starting"), down(), null];
    const sent: SourceSwitchesReport[] = [];
    const logs: string[] = [];
    let reads = 0;
    await reportSwitchesAtStart({
      read: () => (++reads < 3 ? only("mail") : only("fintual")),
      send: async (report) => {
        sent.push(report);
        const err = answers.shift();
        if (err) throw err;
      },
      log: (m) => void logs.push(m),
      delaysMs: [1],
    });
    expect(sent).toEqual([only("mail"), only("mail"), only("fintual"), only("fintual")]);
    expect(logs).toEqual([expect.stringMatching(/not stated yet/), "source switches stated to the server"]);
  });

  it("stops at a refusal, and at a setup file it cannot read, without throwing", async () => {
    const logs: string[] = [];
    let sends = 0;
    const send = async () => {
      sends++;
      throw new IngestRequestError(404, { error: "unknown_ingest_kind", message: "Unknown ingest kind: source-switches" }, "");
    };
    await reportSwitchesAtStart({ read: () => ({}), send, log: (m) => void logs.push(m), delaysMs: [1] });
    expect(sends).toBe(1);
    await reportSwitchesAtStart({
      read: () => {
        throw new Error("setup.json: not JSON");
      },
      send,
      log: (m) => void logs.push(m),
      delaysMs: [1],
    });
    expect(sends).toBe(1);
    expect(logs).toEqual([expect.stringMatching(/refused by the server/), expect.stringMatching(/cannot be read — setup.json/)]);
  });
});
