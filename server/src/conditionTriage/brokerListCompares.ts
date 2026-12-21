/**
 * A broker's movement list compared with the ledger, kept as evidence for the condition triage
 * (docs/condition-triage-plan.md §2.2): one `broker_list_compares` row per applied list, its
 * differences as structured problems beside the text the step prints.
 */
import { z } from "zod";
import type { CashCheckedBroker } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "../db.js";
import { currentAppMessageJobId } from "../appMessages.js";

export const BROKER_LIST_PROBLEM_KINDS = ["listed_missing", "ledger_only", "units_differ", "not_writable"] as const;

/** What the broker's list states for one movement (in the list's own terms). */
export const brokerListedMovementSchema = z
  .object({
    list_id: z.string(),
    occurred_on: z.string(),
    occurred_at: z.string(),
    kind: z.string(),
    ticker: z.string().nullable(),
    amount: z.number(),
    currency: z.string(),
    units: z.number().nullable(),
    counter_amount: z.number().nullable(),
    counter_currency: z.string().nullable(),
    /** The list's own label (the booked note's head); absent on compares stored before it was kept. */
    title: z.string().optional(),
  })
  .strict();
export type BrokerListedMovement = z.infer<typeof brokerListedMovementSchema>;

export const brokerListProblemSchema = z
  .object({
    kind: z.enum(BROKER_LIST_PROBLEM_KINDS),
    /** The ledger row the problem names (`ledger_only`, `units_differ`). */
    movement_id: z.number().int().positive().nullable(),
    listed: brokerListedMovementSchema.nullable(),
    /** Why it was not written, as the step says it. */
    why: z.string(),
    /** For `units_differ`: the shares the ledger books. */
    booked_units: z.number().nullable(),
    /** For `listed_missing`: the gate that held it back. */
    gate: z.enum(["cash", "shares", "shares_rolled_back", "dividend_only", "withdrawal", "ticker_holders"]).nullable(),
  })
  .strict();
export type BrokerListProblem = z.infer<typeof brokerListProblemSchema>;

const problemsSchema = z.array(brokerListProblemSchema);

/** Records one applied list. Runs inside the receiver's transaction, so a dry run stores nothing. */
export function recordBrokerListCompare(row: {
  broker: CashCheckedBroker;
  readAt: string;
  list: unknown;
  problems: BrokerListProblem[];
  written: number;
}): number {
  const problems = problemsSchema.parse(row.problems);
  return Number(
    db
      .prepare(
        `INSERT INTO broker_list_compares (broker, read_at, job_id, list_json, problems_json, written, clean)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(row.broker, row.readAt, currentAppMessageJobId(), JSON.stringify(row.list), JSON.stringify(problems), row.written, problems.length === 0 ? 1 : 0)
      .lastInsertRowid
  );
}

export type BrokerListCompareRow = {
  id: number;
  broker: CashCheckedBroker;
  read_at: string;
  job_id: number | null;
  list_json: string | null;
  problems: BrokerListProblem[];
  written: number;
  clean: boolean;
  created_at: string;
};

/** The newest compares of a broker, newest first. */
export function latestBrokerListCompares(broker: CashCheckedBroker, limit: number): BrokerListCompareRow[] {
  const rows = db
    .prepare(
      `SELECT id, broker, read_at, job_id, list_json, problems_json, written, clean, created_at
       FROM broker_list_compares WHERE broker = ? ORDER BY id DESC LIMIT ?`
    )
    .all(broker, limit) as (Omit<BrokerListCompareRow, "problems" | "clean"> & { problems_json: string; clean: number })[];
  return rows.map(({ problems_json, clean, ...r }) => ({
    ...r,
    clean: clean === 1,
    problems: parseJsonWith(problemsSchema, problems_json, `broker_list_compares ${r.id} problems`),
  }));
}

/** Days a list is kept whole; its problems stay. */
export const BROKER_LIST_KEEP_DAYS = 90;

/** Drops the list text of compares older than {@link BROKER_LIST_KEEP_DAYS}; returns how many. */
export function pruneBrokerListCompares(): number {
  return db
    .prepare(`UPDATE broker_list_compares SET list_json = NULL WHERE list_json IS NOT NULL AND created_at < datetime('now', ?)`)
    .run(`-${BROKER_LIST_KEEP_DAYS} days`).changes;
}
