import { describe, expect, it } from "vitest";
import type { SetupConfig } from "../setup/setupConfig.js";
import type { MachineFacts } from "../start/startPlan.js";
import { machineLines } from "./problemReport.js";

const MARKER = "Zzmarker 12.345.678-5 zzmarker@example.com";

describe("the machine in the problem report", () => {
  it("says what is missing in the words of the start, with no text off the machine or the setup", () => {
    const missing = { dependencies: false, sqlite: false, qpdf: false, pdftotext: false, pythonEnv: false, uv: false, chrome: false, liderReader: MARKER, later: MARKER };
    const setup = {
      version: 1,
      rut: MARKER,
      sources: { santander: { enabled: true }, lider: { enabled: true } },
      fintual: { email: MARKER },
      bcentral: { email: MARKER },
      sec: { contact_email: MARKER },
      mortgage: { lender: MARKER },
    } as unknown as SetupConfig;
    for (const has of [missing, { ...missing, dependencies: true, pythonEnv: true }]) {
      const facts = { platform: MARKER, nodeVersion: MARKER, wantedNodeVersion: MARKER, has, pythonEnvBehind: [MARKER, MARKER] } as unknown as MachineFacts;
      for (const answered of [setup, null]) {
        const text = machineLines(facts, answered).join("\n");
        expect(text).toContain("qpdf no");
        expect(text).toContain("Missing for a start:");
        expect(text).not.toMatch(/zzmarker|12\.345/i);
      }
    }
  });
});
