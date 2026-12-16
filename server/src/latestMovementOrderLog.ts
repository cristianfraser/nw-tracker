/**
 * The order log of the home «Últimos movimientos» (`latestMovements.ts`): a record of the order the
 * list was served in, so that two rows changing places can be proven afterwards (migration 428).
 *
 * Every build of the page bundle's list and the cache warmer's `latest_movements_order` step hand their keyed rows
 * (`LatestKeyedRow`) to {@link recordLatestMovementOrder}, which keeps the top
 * {@link LATEST_MOVEMENTS_ORDER_LOG_LIMIT} rows' order inputs as a snapshot — unless they are the
 * first rows of the last snapshot, inputs and all, which writes nothing (a 15-row response after a
 * 50-row warm is the same order). A *flip* is a pair of rows present in both the
 * previous and the new snapshot whose relative order swapped; a row that is new or left the window
 * is not one. A snapshot with flips raises one keyless notification naming each pair and which
 * order components moved (or that none did: the comparator or the code changed). Snapshots live
 * {@link LATEST_MOVEMENTS_ORDER_LOG_DAYS} days. Diagnostics only, but a failure here is not hidden:
 * it throws like any other code on the path.
 */
import { insertAppMessage } from "./appMessages.js";
import { getAppVersion } from "./appVersion.js";
import { serverConfig } from "./config.js";
import { db } from "./db.js";
import type { LatestKeyedRow } from "./latestMovements.js";
import type { LatestMovementRow } from "nw-tracker-contracts/dto/flows";

export const LATEST_MOVEMENTS_ORDER_LOG_LIMIT = 50;
const LATEST_MOVEMENTS_ORDER_LOG_DAYS = 7;

/** One listed row's order inputs, as stored. */
export type OrderSnapshotRow = {
  arrival_key: string;
  label: string;
  row_on: string;
  stamped: number;
  batch_at_ms: number | null;
  stamp_at_ms: number | null;
  stamp_seq: number | null;
  happened_ms: number | null;
  tie: number;
};

const COMPONENTS = ["batch_at_ms", "row_on", "happened_ms", "stamp_seq", "stamp_at_ms", "stamped", "tie"] as const;
type OrderComponent = (typeof COMPONENTS)[number];

/** One row of a flipped pair: where its inputs were and are, and which of them moved. */
export type OrderFlipSide = { prev: OrderSnapshotRow; next: OrderSnapshotRow; changed: OrderComponent[] };

/** Two rows in both snapshots: `above` was over `below` before and is under it now. */
export type OrderFlip = { above: OrderFlipSide; below: OrderFlipSide };

function changedComponents(prev: OrderSnapshotRow, next: OrderSnapshotRow): OrderComponent[] {
  return COMPONENTS.filter((c) => prev[c] !== next[c]);
}

/** The pairs of rows in both snapshots that swapped relative order (rows only in one are ignored). */
export function findOrderFlips(prev: readonly OrderSnapshotRow[], next: readonly OrderSnapshotRow[]): OrderFlip[] {
  const nextByKey = new Map(next.map((r, i) => [r.arrival_key, { row: r, pos: i }]));
  const common = prev.flatMap((p) => {
    const n = nextByKey.get(p.arrival_key);
    return n ? [{ prev: p, next: n.row, nextPos: n.pos }] : [];
  });
  const flips: OrderFlip[] = [];
  for (let i = 0; i < common.length; i++) {
    for (let j = i + 1; j < common.length; j++) {
      const a = common[i]!;
      const b = common[j]!;
      if (a.nextPos < b.nextPos) continue;
      flips.push({
        above: { prev: a.prev, next: a.next, changed: changedComponents(a.prev, a.next) },
        below: { prev: b.prev, next: b.next, changed: changedComponents(b.prev, b.next) },
      });
    }
  }
  return flips;
}

function shownNameText(name: { kind: string; text?: string }): string {
  return name.kind === "text" && name.text != null ? name.text : name.kind;
}

/** A short human name for a row: its kind, day and shown name (or payment key). */
function rowLabel(row: LatestMovementRow): string {
  switch (row.kind) {
    case "expense":
      return `expense ${row.on} ${shownNameText(row.line.name)}`;
    case "income":
      return `income ${row.on} ${shownNameText(row.income.name)}`;
    case "card_payment":
      return `card payment ${row.on} ${row.payment.key}`;
  }
}

function snapshotRowOf(r: LatestKeyedRow): OrderSnapshotRow {
  const base = { arrival_key: r.row.arrival_key, label: rowLabel(r.row), row_on: r.row.on, tie: r.tie };
  if (!r.key.stamped) {
    return { ...base, stamped: 0, batch_at_ms: null, stamp_at_ms: null, stamp_seq: null, happened_ms: null };
  }
  return { ...base, stamped: 1, batch_at_ms: r.key.batchAtMs, stamp_at_ms: r.stampAtMs, stamp_seq: r.key.seq, happened_ms: r.key.happenedMs };
}

/** What identifies a snapshot's content: each row's key and inputs, in order (the label is derived). */
function signatureOf(rows: readonly OrderSnapshotRow[]): string[] {
  return rows.map((r) =>
    JSON.stringify([r.arrival_key, r.row_on, r.stamped, r.batch_at_ms, r.stamp_at_ms, r.stamp_seq, r.happened_ms, r.tie])
  );
}

/**
 * Whether `next` says nothing the last snapshot did not: it is that snapshot's first rows, inputs
 * and all. The list is prefix-stable (a longer window only adds rows below), so a 15-row response
 * read after a 50-row warm is the same order; a longer one is recorded (it holds rows the last did not).
 */
function isPrefixOf(next: readonly string[], last: readonly string[]): boolean {
  return next.length <= last.length && next.every((s, i) => s === last[i]);
}

type StoredSnapshot = { id: number; taken_at: string; app_commit: string | null };

const ROW_COLUMNS = "arrival_key, label, row_on, stamped, batch_at_ms, stamp_at_ms, stamp_seq, happened_ms, tie";

function newestSnapshot(): { snapshot: StoredSnapshot; rows: OrderSnapshotRow[] } | null {
  const snapshot = db
    .prepare(`SELECT id, taken_at, app_commit FROM latest_movement_order_snapshots ORDER BY id DESC LIMIT 1`)
    .get() as StoredSnapshot | undefined;
  if (!snapshot) return null;
  const rows = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM latest_movement_order_snapshot_rows WHERE snapshot_id = ? ORDER BY position`)
    .all(snapshot.id) as OrderSnapshotRow[];
  return { snapshot, rows };
}

/** The last recorded snapshot's signature; undefined until first needed, null with none stored. */
let lastSignature: string[] | null | undefined;

/** Forgets the in-memory last signature (tests; a process restart does the same). */
export function resetLatestMovementOrderLogForTest(): void {
  lastSignature = undefined;
}

function iso(ms: number | null): string {
  return ms == null ? "null" : new Date(ms).toISOString();
}

function componentValue(c: OrderComponent, r: OrderSnapshotRow): string {
  switch (c) {
    case "batch_at_ms":
    case "happened_ms":
    case "stamp_at_ms":
      return iso(r[c]);
    case "row_on":
    case "stamp_seq":
    case "stamped":
    case "tie":
      return String(r[c]);
  }
}

function sideText(side: OrderFlipSide): string {
  const moved = side.changed.length === 0
    ? "no order input changed"
    : side.changed.map((c) => `${c}: ${componentValue(c, side.prev)} -> ${componentValue(c, side.next)}`).join("; ");
  return `  «${side.next.label}» (${side.next.arrival_key}): ${moved}`;
}

function flipsMessage(
  flips: readonly OrderFlip[],
  prev: StoredSnapshot,
  next: StoredSnapshot
): { title: string; body: string } {
  const lines = [
    `Snapshot ${prev.id} (${prev.taken_at}, commit ${prev.app_commit ?? "unknown"}) -> snapshot ${next.id} (${next.taken_at}, commit ${next.app_commit ?? "unknown"}).`,
  ];
  for (const f of flips) {
    lines.push("", `«${f.above.next.label}» was above «${f.below.next.label}», now below.`, sideText(f.above), sideText(f.below));
    if (f.above.changed.length === 0 && f.below.changed.length === 0) {
      lines.push(`  No order input changed on either row: the comparator or the code changed (commits ${prev.app_commit ?? "unknown"} -> ${next.app_commit ?? "unknown"}).`);
    }
  }
  return { title: `Latest movements order changed: ${flips.length} pair(s)`, body: lines.join("\n") };
}

/** Records the order just served (see the header); nothing when the flag is off or the order is the last one's (or its first rows). */
export function recordLatestMovementOrder(source: "request" | "warm", keyed: readonly LatestKeyedRow[]): void {
  if (!serverConfig().latestMovementsOrderLog) return;
  const rows = keyed.slice(0, LATEST_MOVEMENTS_ORDER_LOG_LIMIT).map(snapshotRowOf);
  const signature = signatureOf(rows);
  if (lastSignature === undefined) {
    const newest = newestSnapshot();
    lastSignature = newest ? signatureOf(newest.rows) : null;
  }
  if (lastSignature !== null && isPrefixOf(signature, lastSignature)) return;
  const commit = getAppVersion().sha;
  db.transaction(() => {
    const previous = newestSnapshot();
    const takenAt = new Date().toISOString();
    const id = Number(
      db
        .prepare(`INSERT INTO latest_movement_order_snapshots (taken_at, source, app_commit, row_count) VALUES (?, ?, ?, ?)`)
        .run(takenAt, source, commit, rows.length).lastInsertRowid
    );
    const insertRow = db.prepare(
      `INSERT INTO latest_movement_order_snapshot_rows (snapshot_id, position, ${ROW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    rows.forEach((r, position) =>
      insertRow.run(id, position, r.arrival_key, r.label, r.row_on, r.stamped, r.batch_at_ms, r.stamp_at_ms, r.stamp_seq, r.happened_ms, r.tie)
    );
    if (previous) {
      const flips = findOrderFlips(previous.rows, rows);
      if (flips.length > 0) {
        const { title, body } = flipsMessage(flips, previous.snapshot, { id, taken_at: takenAt, app_commit: commit });
        insertAppMessage("notification", title, body, { jobId: null });
      }
    }
    const cutoff = new Date(Date.now() - LATEST_MOVEMENTS_ORDER_LOG_DAYS * 86_400_000).toISOString();
    db.prepare(`DELETE FROM latest_movement_order_snapshots WHERE taken_at < ?`).run(cutoff);
  })();
  lastSignature = signature;
}
