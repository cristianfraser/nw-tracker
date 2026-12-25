import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { errorsBeyondUnplaced, loadCfraserOrganizeManifest, unplacedPdfNotices } from "./organizeManifest.js";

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

  it("carries what the organizer filed and its errors", () => {
    const manifest = loadCfraserOrganizeManifest(
      manifestFile({
        cuenta_vista_pdfs: [],
        checking_pdfs: ["cartolas-cuenta-corriente/a.pdf"],
        foreign_checking_pdfs: ["cartolas-cuenta-corriente-me/b.pdf"],
        credit_card_pdfs: [],
        errors: ["DOC-1_2.pdf: no rule places it — its text is neither a card statement nor a cartola (left in the inbox)"],
      })
    );
    expect(manifest.checking_pdfs).toEqual(["cartolas-cuenta-corriente/a.pdf"]);
    expect(manifest.foreign_checking_pdfs).toEqual(["cartolas-cuenta-corriente-me/b.pdf"]);
    expect(manifest.errors).toEqual([expect.stringMatching(/^DOC-1_2\.pdf: no rule places it/)]);
  });

  it("keys each unplaced PDF's notice by its bytes and says how to mark it", () => {
    const sha256 = "ab".repeat(32);
    const manifest = loadCfraserOrganizeManifest(
      manifestFile({ cuenta_vista_pdfs: [], checking_pdfs: [], credit_card_pdfs: [], errors: ["DOC-1_2.pdf: no rule places it"], unplaced: [{ file: "DOC-1_2.pdf", sha256, reason: "no rule places it" }] })
    );
    const notices = unplacedPdfNotices(manifest);
    expect(notices).toEqual([{ subject: "ab".repeat(20), text: expect.stringContaining('mark:not-a-statement -w nw-tracker-ingest -- "DOC-1_2.pdf"') }]);
    expect(notices[0]!.text).toMatch(/^DOC-1_2\.pdf: no rule places it\./);
  });

  it("only an error no unplaced file stands for is a problem of the step", () => {
    const unplaced = [{ file: "DOC-1_2.PDF", sha256: "ab".repeat(32), reason: "no rule places it" }];
    const gone = "GONE-3_4.pdf: moved, then its registry entry could not be written";
    expect(errorsBeyondUnplaced({ errors: ["DOC-1_2.PDF: no rule places it"], unplaced })).toEqual([]);
    expect(errorsBeyondUnplaced({ errors: ["DOC-1_2.PDF: no rule places it", gone], unplaced })).toEqual([gone]);
  });

  it("reads a manifest written before unplaced files were listed as having none", () => {
    expect(loadCfraserOrganizeManifest(manifestFile({ cuenta_vista_pdfs: [], checking_pdfs: [], credit_card_pdfs: [], errors: [] })).unplaced).toEqual([]);
  });
});
