/**
 * The staged DJ 1929 broker files (`cfraser/dj1929-broker-files/<broker>/<año tributario>/`, written
 * by `fetch:fintual-dj1929`; docs/dj1929-plan.md phase 4): which file stands for each broker and
 * year, and its payload for the server.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseDj1929Csv, type BrokerDj1929FilePayload } from "nw-tracker-contracts";
import { resolveDj1929BrokerFilesDir } from "../email/fintualDj1929.js";

const BROKERS: readonly BrokerDj1929FilePayload["broker"][] = ["fintual", "racional"];
const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2}) /;

export type StagedDj1929File = { broker: BrokerDj1929FilePayload["broker"]; taxYear: number; file: string };

function subdirs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/**
 * The newest `.csv` per broker and año tributario (by the date prefix of its name, then by name):
 * a later mail of the same year is the broker's correction. A folder that is no broker or year, or
 * a csv with no date prefix, throws: the fetcher writes neither.
 */
export function newestDj1929Files(root: string = resolveDj1929BrokerFilesDir()): StagedDj1929File[] {
  const found: StagedDj1929File[] = [];
  for (const brokerName of subdirs(root)) {
    const broker = BROKERS.find((b) => b === brokerName);
    if (!broker) throw new Error(`${path.join(root, brokerName)}: not a broker folder (${BROKERS.join(", ")})`);
    for (const yearName of subdirs(path.join(root, broker))) {
      if (!/^\d{4}$/.test(yearName)) throw new Error(`${path.join(root, broker, yearName)}: not an año tributario folder`);
      const dir = path.join(root, broker, yearName);
      const names = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".csv"))
        .map((e) => e.name);
      for (const name of names) if (!DATE_PREFIX.test(name)) throw new Error(`${path.join(dir, name)}: no «YYYY-MM-DD » date prefix`);
      const newest = names.sort((a, b) => (a.slice(0, 10) === b.slice(0, 10) ? a.localeCompare(b) : a.slice(0, 10).localeCompare(b.slice(0, 10)))).at(-1);
      if (newest) found.push({ broker, taxYear: Number(yearName), file: path.join(dir, newest) });
    }
  }
  return found;
}

/** The payload for a staged file; a file `parseDj1929Csv` refuses throws, naming it. */
export function dj1929FilePayload(staged: StagedDj1929File): BrokerDj1929FilePayload {
  const bytes = fs.readFileSync(staged.file);
  const name = path.basename(staged.file);
  let rows;
  try {
    // latin1: every byte is one character, so a non-ASCII byte reaches the strict parser and fails there.
    rows = parseDj1929Csv(bytes.toString("latin1"));
  } catch (err) {
    throw new Error(`${staged.file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { broker: staged.broker, tax_year: staged.taxYear, file: { name, sha256: createHash("sha256").update(bytes).digest("hex") }, rows };
}
