/**
 * The inbox organizer's manifest (`organize:inbox --manifest=…`): which PDFs it filed this run, so
 * the pipeline imports just those, and the inbox PDFs it left unplaced (`errors`), which the
 * pipeline reports as the step's problems.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveCfraserDir } from "../paths.js";

export type CfraserOrganizeManifest = {
  cuenta_vista_pdfs: string[];
  checking_pdfs: string[];
  credit_card_pdfs: string[];
  errors: string[];
};

export function resolveCfraserOrganizeManifestPath(): string {
  return path.join(resolveCfraserDir(), "inbox-organize-manifest.json");
}

export function emptyCfraserOrganizeManifest(): CfraserOrganizeManifest {
  return { cuenta_vista_pdfs: [], checking_pdfs: [], credit_card_pdfs: [], errors: [] };
}

export function loadCfraserOrganizeManifest(
  manifestPath = resolveCfraserOrganizeManifestPath()
): CfraserOrganizeManifest {
  if (!fs.existsSync(manifestPath)) return emptyCfraserOrganizeManifest();
  // json-ok: written by our own organize-cfraser-statement-pdfs.py
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<Record<keyof CfraserOrganizeManifest, string[]>>;
  return {
    cuenta_vista_pdfs: [...(raw.cuenta_vista_pdfs ?? [])],
    checking_pdfs: [...(raw.checking_pdfs ?? [])],
    credit_card_pdfs: [...(raw.credit_card_pdfs ?? [])],
    errors: [...(raw.errors ?? [])],
  };
}

/** `cartolas-cuenta-vista/foo.pdf` → `foo.pdf` */
export function basenameFromCfraserOrganizePath(relPath: string): string {
  return path.basename(relPath);
}

export function basenamesFromCfraserOrganizePaths(relPaths: string[]): string[] {
  return relPaths.map(basenameFromCfraserOrganizePath);
}
