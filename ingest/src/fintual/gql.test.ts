/** When Fintual's signed-in read is left out: the source switched off, or no session ever kept. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { saveSetupConfig } from "../setup/setupConfig.js";
import { fintualReadLeftOut } from "./gql.js";

describe("fintualReadLeftOut", () => {
  beforeEach(() => {
    process.env.CFRASER_CSV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-fintual-gate-"));
    process.env.FINTUAL_COOKIE = "";
  });

  it("is a reason while nobody signed in, and none once a session is kept", () => {
    expect(fintualReadLeftOut(() => null)).toMatch(/^no Fintual session/);
    expect(fintualReadLeftOut(() => "vitest-cookie")).toBeNull();
    process.env.FINTUAL_COOKIE = "vitest-env-cookie";
    expect(fintualReadLeftOut(() => null)).toBeNull();
  });

  it("is the switch's reason where the setup turned Fintual off, session or not", () => {
    saveSetupConfig({ version: 1, sources: { mail: { enabled: true }, fintual: { enabled: false } } });
    expect(fintualReadLeftOut(() => "vitest-cookie")).toBe("fintual is switched off (npm run setup)");
    saveSetupConfig({ version: 1, sources: { mail: { enabled: true } } });
    expect(fintualReadLeftOut(() => "vitest-cookie")).toBe("fintual is not set up yet (npm run setup)");
  });
});
