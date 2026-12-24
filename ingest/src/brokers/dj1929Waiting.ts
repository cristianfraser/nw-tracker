/**
 * The DJ 1929 broker files the server could not take yet (`ingestWaitingFor`: a rate series the
 * install has not loaded), kept as `<root>/.waiting.json`. No run imports these files, mailed once
 * a year; the nightly's `--waiting` form sends them again only while this file names one, so a
 * file that waited imports by itself the night after the rate arrives.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveDj1929BrokerFilesDir } from "../email/fintualDj1929.js";

const waitingSchema = z.strictObject({ files: z.array(z.strictObject({ sha256: z.string(), name: z.string(), waiting_for: z.string() })) });
export type Dj1929Waiting = z.infer<typeof waitingSchema>["files"];

const waitingFile = (root: string) => path.join(root, ".waiting.json");

export function readDj1929Waiting(root: string = resolveDj1929BrokerFilesDir()): Dj1929Waiting {
  const file = waitingFile(root);
  if (!fs.existsSync(file)) return [];
  // json-ok: this module's own state file, held to its schema
  return waitingSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))).files;
}

/** Replace the list; an empty one removes the file. */
export function writeDj1929Waiting(files: Dj1929Waiting, root: string = resolveDj1929BrokerFilesDir()): void {
  const file = waitingFile(root);
  if (files.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.writeFileSync(file, `${JSON.stringify({ files }, null, 2)}\n`);
}
