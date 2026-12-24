/**
 * What `npm run setup` decided (`cfraser/setup.json`): the RUT, asked once, and one on/off switch per
 * source. A leaf: the atom catalog reads the switches through it.
 *
 *   { "version": 1, "rut": "12345678-5", "sources": { "mail": { "enabled": true }, "racional": { "enabled": false } } }
 *
 * A switch covers the steps that need that source's own sign-in or config (`Atom.source`,
 * `runner/atoms.ts`); a document the source mails is the mail source's. No file means every source
 * is on: an installation set up by hand, before this file existed, runs every step as it always
 * did. Once the file exists a source is on only when it says so: one it does not name was never
 * answered (the wizard was closed half-way) and stays off until it is. The file is read at each
 * use, so a change needs no restart.
 * It holds no secret: passwords are Keychain items (`keychain.ts`).
 */
import { SOURCE_IDS, type SourceId } from "nw-tracker-contracts";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { rutVerifierHolds } from "nw-tracker-contracts/formats/identifiers";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";

export { SOURCE_IDS, type SourceId };

const setupConfigSchema = z
  .object({
    version: z.literal(1),
    /** With its verifier digit, which must hold: a mistyped RUT opens no PDF and signs in nowhere. */
    rut: z.string().refine(rutVerifierHolds, "not a RUT whose verifier digit holds").optional(),
    sources: z.partialRecord(z.enum(SOURCE_IDS), z.object({ enabled: z.boolean() }).strict()),
    /** Fintual has no config file of its own: its sign-in e-mail is kept here. */
    fintual: z.object({ email: z.email() }).strict().optional(),
    /** The Banco Central account's e-mail, kept for the wizard; the server reads it off the Keychain item. */
    bcentral: z.object({ email: z.email() }).strict().optional(),
  })
  .strict();

export type SetupConfig = z.infer<typeof setupConfigSchema>;

export function setupConfigPath(): string {
  return path.join(resolveCfraserDir(), "setup.json");
}

/** The stored setup, or null when the wizard never ran here; a file the schema refuses throws. */
export function loadSetupConfig(): SetupConfig | null {
  const file = setupConfigPath();
  if (!fs.existsSync(file)) return null;
  return parseJsonWith(setupConfigSchema, fs.readFileSync(file, "utf8"), file);
}

export function saveSetupConfig(config: SetupConfig): void {
  const file = setupConfigPath();
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(setupConfigSchema.parse(config), null, 2)}\n`);
}

/** Whether each source is on, or null when the wizard never ran here (everything runs). */
export function sourceSwitches(): Record<SourceId, boolean> | null {
  const config = loadSetupConfig();
  if (config === null) return null;
  return Object.fromEntries(SOURCE_IDS.map((source) => [source, config.sources[source]?.enabled === true])) as Record<SourceId, boolean>;
}

/** Why a source's steps are left out, or null when they run (see the header for what absent means). */
export function sourceSwitchedOff(source: SourceId): string | null {
  const config = loadSetupConfig();
  if (config === null) return null;
  const enabled = config.sources[source]?.enabled;
  if (enabled === true) return null;
  return enabled === false ? `${source} is switched off (npm run setup)` : `${source} is not set up yet (npm run setup)`;
}
