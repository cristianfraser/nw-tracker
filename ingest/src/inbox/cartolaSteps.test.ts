import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkingCartolaStep, cuentaVistaCartolaStep, deferStepFailure, foreignCheckingCartolaStep, inboxHoldsPdf, organizeStepOutcome } from "./cartolaSteps.js";

const base = { force: false, skipCheckingPdf: false, skipPdfParse: false, dryRun: false, pdfFiled: [], pending: [] };

describe("the inbox pipeline's cartola steps", () => {
  it("a PDF arriving alone sends that PDF and no xlsx (an empty list is none)", () => {
    expect(checkingCartolaStep({ ...base, pdfFiled: ["2026-10-30 cartola.pdf"] })).toEqual({ script: "import:checking-cartolas", args: ["--only-xlsx=", "--only-pdf=2026-10-30 cartola.pdf"] });
  });

  it("pending cartolas are sent again with the run's own, each by its format, and alone when nothing was filed", () => {
    expect(checkingCartolaStep({ ...base, pdfFiled: ["2026-10-30 cartola.pdf"], pending: ["2026-09-30 cartola.pdf", "Agosto 2026.xlsx"] })).toEqual({ script: "import:checking-cartolas", args: ["--only-xlsx=Agosto 2026.xlsx", "--only-pdf=2026-10-30 cartola.pdf,2026-09-30 cartola.pdf"] });
    expect(checkingCartolaStep({ ...base, pending: ["Agosto 2026.xlsx"] })).toEqual({ script: "import:checking-cartolas", args: ["--only-xlsx=Agosto 2026.xlsx", "--xlsx-only"] });
    expect(cuentaVistaCartolaStep({ force: false, skipPdfParse: false, dryRun: false, pdfFiled: [], pending: ["vista 84.pdf"] })).toEqual({ script: "import:cuenta-vista-cartolas", args: ["--only-pdf=vista 84.pdf"] });
    expect(foreignCheckingCartolaStep({ force: false, skipPdfParse: false, dryRun: false, pdfFiled: ["me 1.pdf"], pending: ["me 1.pdf"] })).toEqual({ script: "import:foreign-checking-cartolas", args: ["--only-pdf=me 1.pdf"] });
  });

  it("nothing filed and nothing pending runs no step; --checking scans everything", () => {
    expect(checkingCartolaStep(base)).toBeNull();
    expect(cuentaVistaCartolaStep({ force: false, skipPdfParse: false, dryRun: false, pdfFiled: [], pending: [] })).toBeNull();
    expect(checkingCartolaStep({ ...base, force: true })).toEqual({ script: "import:checking-cartolas", args: [] });
  });

  it("the organizer runs only when the inbox holds a PDF, whatever its case", () => {
    const inbox = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-pdf-"));
    try {
      expect(inboxHoldsPdf(path.join(inbox, "missing"))).toBe(false);
      fs.writeFileSync(path.join(inbox, "ultimos movimientos-Cuenta Corriente.xlsx"), "x");
      fs.mkdirSync(path.join(inbox, "duplicates"));
      expect(inboxHoldsPdf(inbox)).toBe(false);
      fs.writeFileSync(path.join(inbox, "TC_NAC-1_2.PDF"), "x");
      expect(inboxHoldsPdf(inbox)).toBe(true);
    } finally {
      fs.rmSync(inbox, { recursive: true, force: true });
    }
  });

  it("a failing cartola step is deferred: the first failure is kept for the end", () => {
    let deferred = 0;
    deferred = deferStepFailure(deferred, 1);
    deferred = deferStepFailure(deferred, 0);
    deferred = deferStepFailure(deferred, 2);
    expect(deferred).toBe(1);
  });
});

describe("the checking cartola reader's lists", () => {
  it("an empty xlsx list reads no xlsx; no list reads every one", async () => {
    const { readCheckingCartolas } = await import("../santander/cartolas.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cartola-xlsx-"));
    fs.writeFileSync(path.join(dir, "cartola cuenta corriente 2026-10.xlsx"), "not a workbook");
    expect(readCheckingCartolas({ dir, pdf: false, skipPdfParse: true, onlyXlsx: [] })).toEqual({ statements: [], unreadable: [], accountNumbers: new Map() });
    expect(readCheckingCartolas({ dir, pdf: false, skipPdfParse: true }).unreadable.map((u) => u.document)).toEqual(["cartola cuenta corriente 2026-10.xlsx"]);
  });
  it("an organizer that passes is ok whatever it left unplaced; one that fails defers with its manifest and stops the pipeline without it", () => {
    expect(organizeStepOutcome(0, true)).toBe("ok");
    expect(organizeStepOutcome(1, true)).toBe("defer");
    expect(organizeStepOutcome(1, false)).toBe("exit");
  });
});
