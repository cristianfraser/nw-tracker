import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { brokerBalanceSchema, brokerHoldingsListSchema, type BrokerMovement } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type { RacionalHoldingsRead } from "./holdingsRead.js";
import { resolveMovementsDir } from "../paths.js";
import { racionalListRowKey, racionalRowToMovements, type RacionalScrapedRow } from "./movements.js";

/**
 * The reads a Racional crawl staged in `cfraser/racional-movements/`, one per crawl stamp:
 * `movements-<stamp>.json` (the list rows). A read stays staged until the server applies it with
 * nothing to fix, then moves to `imported/` with the crawl's other files.
 */
export type StagedRacionalRead = {
  stamp: string;
  /** The crawl's own UTC instant, from its stamp. */
  read_at: string;
  movements_file: string;
};

const RE_READ_FILE = /^movements-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.json$/;

export function listStagedRacionalReads(dir = resolveMovementsDir("racional")): StagedRacionalRead[] {
  if (!fs.existsSync(dir)) return [];
  const reads: StagedRacionalRead[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const m = RE_READ_FILE.exec(name);
    if (!m) continue;
    reads.push({
      stamp: `${m[1]}T${m[2]}-${m[3]}-${m[4]}`,
      read_at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.000Z`,
      movements_file: path.join(dir, name),
    });
  }
  return reads.sort((a, b) => a.stamp.localeCompare(b.stamp));
}

export type DecodedRacionalRead = {
  movements: BrokerMovement[];
  /** The list key of the read's first row (the cursor it sets once applied); null for an empty list. */
  first_row_key: string | null;
};

/** Decodes a staged read; throws on a row it cannot read (an unmapped kind, a changed shape). */
export function decodeStagedRacionalRead(read: StagedRacionalRead): DecodedRacionalRead {
  const rows = JSON.parse(fs.readFileSync(read.movements_file, "utf8")) as RacionalScrapedRow[];
  if (!Array.isArray(rows)) throw new Error(`${path.basename(read.movements_file)} is not a list of movement rows`);
  // A row may describe several movements (a portfolio liquidation: its sells plus the caja).
  return { movements: rows.flatMap(racionalRowToMovements), first_row_key: rows[0] ? racionalListRowKey(rows[0]) : null };
}

/** Moves every file of the crawl (`*-<stamp>.json`: list, API calls, summary) to `imported/`. */
export function archiveRacionalRead(read: StagedRacionalRead, dir = resolveMovementsDir("racional")): string[] {
  const out = path.join(dir, "imported");
  fs.mkdirSync(out, { recursive: true });
  const moved: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(`-${read.stamp}.json`)) continue;
    fs.renameSync(path.join(dir, name), path.join(out, name));
    moved.push(name);
  }
  return moved;
}

const RE_HOLDINGS_FILE = /^holdings-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.json$/;

/** A crawl's staged cash and shares (`holdings-<stamp>.json`, `holdingsRead.ts`). */
export type StagedRacionalHoldings = { stamp: string; read_at: string; file: string };

const racionalHoldingsReadSchema = z.object({ cash: brokerBalanceSchema, holdings: brokerHoldingsListSchema }).strict();

/** The staged holdings reads, oldest first. */
export function listStagedRacionalHoldings(dir = resolveMovementsDir("racional")): StagedRacionalHoldings[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const m = RE_HOLDINGS_FILE.exec(name);
      return m ? [{ stamp: `${m[1]}T${m[2]}-${m[3]}-${m[4]}`, read_at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.000Z`, file: path.join(dir, name) }] : [];
    });
}

/** A staged holdings read; throws on a file that is not one. */
export function decodeStagedRacionalHoldings(read: StagedRacionalHoldings): RacionalHoldingsRead {
  return parseJsonWith(racionalHoldingsReadSchema, fs.readFileSync(read.file, "utf8"), path.basename(read.file));
}

/** Moves a holdings file to `imported/` (it may already be there, moved with its crawl's movements). */
export function archiveRacionalHoldings(read: StagedRacionalHoldings, dir = resolveMovementsDir("racional")): void {
  if (!fs.existsSync(read.file)) return;
  const out = path.join(dir, "imported");
  fs.mkdirSync(out, { recursive: true });
  fs.renameSync(read.file, path.join(out, path.basename(read.file)));
}
