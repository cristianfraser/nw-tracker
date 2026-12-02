import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCfraserOrganizeManifest } from "./organizeManifest.js";

describe("the organize manifest", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const manifestFile = (body: unknown) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "organize-manifest-"));
    dirs.push(dir);
    const file = path.join(dir, "manifest.json");
    fs.writeFileSync(file, JSON.stringify(body));
    return file;
  };

  it("carries the inbox PDFs the organizer left unplaced, for the step's problems", () => {
    const manifest = loadCfraserOrganizeManifest(
      manifestFile({
        cuenta_vista_pdfs: [],
        checking_pdfs: ["cartolas-cuenta-corriente/a.pdf"],
        credit_card_pdfs: [],
        errors: ["DOC-1_2.pdf: no rule places it — its text is neither a card statement nor a cartola (left in the inbox)"],
      })
    );
    expect(manifest.checking_pdfs).toEqual(["cartolas-cuenta-corriente/a.pdf"]);
    expect(manifest.errors).toEqual([expect.stringMatching(/^DOC-1_2\.pdf: no rule places it/)]);
  });
});
