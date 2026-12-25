/**
 * The AFC cartolas the mail fetcher staged (`cfraser/afc-certs/cartolas/`), read. One that does not
 * parse (the 2019 table layout is refused) fails only itself: the callers send the rest and fail the step naming it.
 */
import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import fs from "node:fs";
import path from "node:path";
import { resolveAfcCartolasDir } from "../email/afcCartolas.js";
import { parseAfcCartola, pdfTextLayout, type AfcCartola } from "./documents.js";

export type StagedAfcCartolas = { files: string[]; cartolas: AfcCartola[]; unreadable: { file: string; error: string }[] };

export function readStagedAfcCartolas(dir: string = resolveAfcCartolasDir(), textOf: (file: string) => string = pdfTextLayout): StagedAfcCartolas {
  const out: StagedAfcCartolas = { files: [], cartolas: [], unreadable: [] };
  const staged = fs.existsSync(dir) ? fs.readdirSync(dir).filter(isPdfFileName).sort() : [];
  for (const file of staged) {
    try {
      out.cartolas.push(parseAfcCartola(textOf(path.join(dir, file))));
      out.files.push(file);
    } catch (err) {
      out.unreadable.push({ file, error: err instanceof Error ? err.message.split("\n")[0]! : String(err) });
    }
  }
  return out;
}
