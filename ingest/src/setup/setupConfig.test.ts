import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadSetupConfig, saveSetupConfig, setupConfigPath, sourceSwitchedOff, sourceSwitches } from "./setupConfig.js";

describe("cfraser/setup.json", () => {
  beforeEach(() => {
    process.env.CFRASER_CSV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "setup-config-"));
  });
  const write = (config: unknown) => fs.writeFileSync(setupConfigPath(), JSON.stringify(config));

  it("is absent on an installation set up by hand: nothing is stored and every source runs", () => {
    expect(loadSetupConfig()).toBeNull();
    expect(sourceSwitchedOff("santander")).toBeNull();
    expect(sourceSwitchedOff("mail")).toBeNull();
    expect(sourceSwitches()).toBeNull();
  });

  it("once it exists, runs only the sources it says are on", () => {
    write({ version: 1, sources: { racional: { enabled: false }, santander: { enabled: true } } });
    expect(sourceSwitchedOff("racional")).toMatch(/racional is switched off/);
    expect(sourceSwitchedOff("santander")).toBeNull();
    // A source the file does not name was never answered (the wizard was closed half-way): off until it is.
    expect(sourceSwitchedOff("lider")).toMatch(/lider is not set up yet/);
    expect(sourceSwitches()).toMatchObject({ santander: true, racional: false, lider: false, mail: false });
  });

  it("reads back what it saves, in the cfraser folder", () => {
    const config = { version: 1 as const, rut: "12.345.678-5", sources: { mail: { enabled: true } }, fintual: { email: "me@example.com" } };
    saveSetupConfig(config);
    expect(loadSetupConfig()).toEqual(config);
  });

  it("refuses a RUT whose verifier does not hold, a source or a key it does not know, and another version", () => {
    for (const bad of [
      { version: 1, rut: "12.345.678-9", sources: {} },
      { version: 1, sources: { bancoestado: { enabled: true } } },
      { version: 1, sources: { mail: { enabled: true, password: "x" } } },
      { version: 1, sources: {}, pasword: "x" },
      { version: 1, sources: { mail: { enabled: "yes" } } },
      { version: 2, sources: {} },
      { version: 1 },
    ]) {
      write(bad);
      expect(() => loadSetupConfig(), JSON.stringify(bad)).toThrow(/setup\.json/);
    }
    expect(() => saveSetupConfig({ version: 1, rut: "1-1", sources: {} })).toThrow();
  });
});
