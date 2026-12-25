import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { afcLoginMethod, loadBankConfig, mailDocumentRut } from "../config.js";

describe("the sign-in files", () => {
  let cfraserDir: string;
  let prevEnv: string | undefined;
  beforeEach(() => {
    cfraserDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cfraser-"));
    prevEnv = process.env.CFRASER_CSV_DIR;
    process.env.CFRASER_CSV_DIR = cfraserDir;
  });
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = prevEnv;
    fs.rmSync(cfraserDir, { recursive: true, force: true });
  });
  const write = (cfg: Record<string, unknown>) =>
    fs.writeFileSync(path.join(cfraserDir, "metlife-fetch.json"), JSON.stringify({ rut: "11.111.111-1", ...cfg }));

  it("signs in with the RUT and the metlife Keychain item", () => {
    write({});
    const config = loadBankConfig("metlife");
    expect(config.loginAccount).toBe("11.111.111-1");
    expect(config.keychain_service).toBe("nw-tracker-metlife");
  });

  it("the AFC's sign-in is its own clave unless its file names ClaveÚnica", () => {
    expect(afcLoginMethod()).toBe("afc");
    const write = (cfg: Record<string, unknown>) => fs.writeFileSync(path.join(cfraserDir, "afc-fetch.json"), JSON.stringify(cfg));
    write({ rut: "11.111.111-1" });
    expect(afcLoginMethod()).toBe("afc");
    write({ rut: "11.111.111-1", login: "clave_unica" });
    expect(afcLoginMethod()).toBe("clave_unica");
    write({ rut: "11.111.111-1", login: "claveunica" });
    expect(() => afcLoginMethod()).toThrow(/"login" must be/);
  });

  it("gives a mailed PDF's RUT from a file that holds no sign-in", () => {
    expect(() => mailDocumentRut("buk")).toThrow(/npm run setup/);
    // What the wizard writes for a source left off: the RUT and no work e-mail.
    fs.writeFileSync(path.join(cfraserDir, "buk-fetch.json"), JSON.stringify({ rut: "11.111.111-1", keychain_service: "nw-tracker-buk" }));
    expect(mailDocumentRut("buk")).toBe("11.111.111-1");
    expect(() => loadBankConfig("buk")).toThrow();
  });
});
