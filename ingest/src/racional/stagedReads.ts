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

/** The reads applied and archived after the oldest of `staged`: a day one of them has whole is booked. */
export function listRacionalReadsAppliedAfter(staged: readonly StagedRacionalRead[], dir = resolveMovementsDir("racional")): StagedRacionalRead[] {
  const oldest = staged[0];
  return oldest === undefined ? [] : listStagedRacionalReads(path.join(dir, "imported")).filter((r) => r.stamp > oldest.stamp);
}

export type DecodedRacionalRead = {
  movements: BrokerMovement[];
  /** The list key of the read's first new row (the cursor it sets once applied); null for a list with none. */
  first_row_key: string | null;
  /** Rows that do not decode (an unmapped kind, a changed shape), by the day they print. */
  unread: { occurred_on: string; title: string; reason: string }[];
  /** Days with a row that is unread or was not opened, whose rows a later read, staged or applied, all lists complete: that one brings them. */
  answered_days: string[];
};

type ListRow = { key: string; day: string; title: string; movements: BrokerMovement[]; reason: string | null; pending: boolean; asked_again: boolean };

const whyUnread = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Each row of a staged list with its movements, or why it does not decode. Throws when no row decodes (the
 * list's shape changed) and on such a row that prints no day: nothing says which rows wait with it.
 */
function listRows(read: StagedRacionalRead): ListRow[] {
  const rows = JSON.parse(fs.readFileSync(read.movements_file, "utf8")) as RacionalScrapedRow[];
  if (!Array.isArray(rows)) throw new Error(`${path.basename(read.movements_file)} is not a list of movement rows`);
  let firstError: unknown = null;
  const out = rows.map((row): ListRow => {
    const key = racionalListRowKey(row);
    const how = { pending: row.status === "pending" || /^pending-/i.test(row.kind_class ?? ""), asked_again: row.asked_again === true };
    try {
      // A row may describe several movements (a portfolio liquidation: its sells plus the caja).
      const movements = racionalRowToMovements(row);
      return { key, day: row.occurred_on ?? movements[0]!.occurred_on, title: row.title, movements, reason: null, ...how };
    } catch (err) {
      firstError ??= err;
      const day = row.occurred_on;
      if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw err;
      return { key, day, title: String(row.title), movements: [], reason: whyUnread(err), ...how };
    }
  });
  if (firstError !== null && out.every((r) => r.reason !== null)) throw firstError;
  return out;
}

const complete = (r: ListRow): boolean => r.reason === null && r.movements.every((m) => m.incomplete === null);

/**
 * Whether `later` lists every one of `rows`, as many times, and complete. A row that was pending may be gone from a day
 * asked for again whole: the site states it under its final amount, or cancelled it.
 */
function listsComplete(later: readonly ListRow[], rows: readonly ListRow[]): boolean {
  return rows.every(({ key, day, pending }) => {
    const same = later.filter((r) => r.key === key);
    const wholeDay = later.filter((r) => r.day === day && r.asked_again);
    if (same.length === 0 && pending && wholeDay.length > 0) return wholeDay.every(complete);
    return same.length >= rows.filter((r) => r.key === key).length && same.every(complete);
  });
}

/**
 * Decodes the staged reads, oldest first, each to its read or to why it cannot be sent. A row that was not opened, or
 * does not decode, stays so in its read for good; the crawl lists it again and a later read has it whole. A day whose
 * rows such a read all lists is left to it, whole: movements are told apart by their day's sums. `applied`: the later
 * reads already archived, or a day would wait again as soon as the read that brought it left the folder.
 */
export function decodeStagedRacionalReads(
  reads: readonly StagedRacionalRead[],
  applied: readonly StagedRacionalRead[] = []
): (DecodedRacionalRead | { error: string })[] {
  const listOf = (read: StagedRacionalRead) => {
    try {
      return listRows(read);
    } catch (err) {
      return { error: whyUnread(err) };
    }
  };
  const lists = reads.map(listOf);
  const appliedLists = applied.map((read) => ({ stamp: read.stamp, rows: listOf(read) }));
  return lists.map((rows, i) => {
    if ("error" in rows) return rows;
    const appliedLater = appliedLists.filter((a) => a.stamp > reads[i]!.stamp).map((a) => a.rows);
    const later = [...lists.slice(i + 1), ...appliedLater].filter((l): l is ListRow[] => !("error" in l));
    const badDays = [...new Set(rows.filter((r) => !complete(r)).map((r) => r.day))];
    const answered = new Set(badDays.filter((day) => later.some((l) => listsComplete(l, rows.filter((r) => r.day === day)))));
    const kept = rows.filter((r) => !answered.has(r.day));
    return {
      movements: kept.flatMap((r) => r.movements),
      first_row_key: rows.find((r) => !r.asked_again)?.key ?? null,
      unread: kept.flatMap((r) => (r.reason === null ? [] : [{ occurred_on: r.day, title: r.title, reason: r.reason }])),
      answered_days: [...answered].sort(),
    };
  });
}

/** The days with a row no staged read has whole: the crawl lists them again. A list that does not decode asks for none. */
export function racionalDaysToAskAgain(dir = resolveMovementsDir("racional")): Set<string> {
  const days = new Set<string>();
  const staged = listStagedRacionalReads(dir);
  for (const read of decodeStagedRacionalReads(staged, listRacionalReadsAppliedAfter(staged, dir))) {
    if ("error" in read) continue;
    for (const r of read.unread) days.add(r.occurred_on);
    for (const m of read.movements) if (m.incomplete != null) days.add(m.occurred_on);
  }
  return days;
}

/** Whether each row of a crawl decodes with nothing missing. */
export function racionalRowsComplete(rows: readonly RacionalScrapedRow[]): boolean {
  return rows.every((row) => {
    try {
      return racionalRowToMovements(row).every((m) => m.incomplete === null);
    } catch {
      return false;
    }
  });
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
