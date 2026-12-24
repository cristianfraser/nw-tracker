/** The AFC cartolas the mail fetcher staged (`cfraser/afc-certs/cartolas/`), read. A PDF that does not parse throws. */
import fs from "node:fs";
import path from "node:path";
import { resolveAfcCartolasDir } from "../email/afcCartolas.js";
import { parseAfcCartola, pdfTextLayout, type AfcCartola } from "./documents.js";

export function readStagedAfcCartolas(): { files: string[]; cartolas: AfcCartola[] } {
  const dir = resolveAfcCartolasDir();
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".pdf")).sort() : [];
  return { files, cartolas: files.map((f) => parseAfcCartola(pdfTextLayout(path.join(dir, f)))) };
}
