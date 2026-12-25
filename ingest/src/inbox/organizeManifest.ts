/**
 * The inbox organizer's manifest (`organize:inbox --manifest=…`): which PDFs it filed this run, so
 * the pipeline imports just those, the inbox PDFs it left unplaced (`unplaced`), each a condition
 * the pipeline raises, and every error of the run (`errors`): the unplaced files' reasons, plus
 * any that is no file left in the inbox, which fails the step.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveCfraserDir } from "../paths.js";

export type CfraserOrganizeManifest = {
  cuenta_vista_pdfs: string[];
  checking_pdfs: string[];
  foreign_checking_pdfs: string[];
  credit_card_pdfs: string[];
  errors: string[];
  /** The same unplaced files one by one: the sha256 of each one's bytes keys its condition and its «not a statement» mark. */
  unplaced: { file: string; sha256: string; reason: string }[];
};

export function resolveCfraserOrganizeManifestPath(): string {
  return path.join(resolveCfraserDir(), "inbox-organize-manifest.json");
}

export function emptyCfraserOrganizeManifest(): CfraserOrganizeManifest {
  return { cuenta_vista_pdfs: [], checking_pdfs: [], foreign_checking_pdfs: [], credit_card_pdfs: [], errors: [], unplaced: [] };
}

export function loadCfraserOrganizeManifest(
  manifestPath = resolveCfraserOrganizeManifestPath()
): CfraserOrganizeManifest {
  if (!fs.existsSync(manifestPath)) return emptyCfraserOrganizeManifest();
  // json-ok: written by our own organize-cfraser-statement-pdfs.py
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<CfraserOrganizeManifest>;
  return {
    cuenta_vista_pdfs: [...(raw.cuenta_vista_pdfs ?? [])],
    checking_pdfs: [...(raw.checking_pdfs ?? [])],
    foreign_checking_pdfs: [...(raw.foreign_checking_pdfs ?? [])],
    credit_card_pdfs: [...(raw.credit_card_pdfs ?? [])],
    errors: [...(raw.errors ?? [])],
    unplaced: [...(raw.unplaced ?? [])],
  };
}

/**
 * One keyed notice per inbox PDF the organizer left unplaced (`inbox-pdf-unplaced`), keyed by the
 * file's bytes: it stands while the file is in the inbox unplaced and unmarked, and says how to
 * mark it.
 */
export function unplacedPdfNotices(manifest: Pick<CfraserOrganizeManifest, "unplaced">): { subject: string; text: string }[] {
  return manifest.unplaced.map((u) => ({
    // A subject holds 40 characters: the first 40 of the 64 hex digits.
    subject: u.sha256.slice(0, 40),
    text:
      `${u.file}: ${u.reason}. If it is a statement, its rule is missing; if it is a known document, add its title to ` +
      `ingest/python/non_statement_templates.json; if it is neither: npm run mark:not-a-statement -w nw-tracker-ingest -- "${u.file}"`,
  }));
}

/**
 * The organizer's errors that no unplaced file stands for (each error of a file starts with its
 * name): the step's problems when the organizer fails. The same rule as its `errors_beyond_unplaced`.
 */
export function errorsBeyondUnplaced(manifest: Pick<CfraserOrganizeManifest, "errors" | "unplaced">): string[] {
  return manifest.errors.filter((err) => !manifest.unplaced.some((u) => err.startsWith(`${u.file}: `)));
}

/** `cartolas-cuenta-vista/foo.pdf` → `foo.pdf` */
export function basenameFromCfraserOrganizePath(relPath: string): string {
  return path.basename(relPath);
}

export function basenamesFromCfraserOrganizePaths(relPaths: string[]): string[] {
  return relPaths.map(basenameFromCfraserOrganizePath);
}
