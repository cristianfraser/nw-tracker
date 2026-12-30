/**
 * The goal movements an automatic certificado import wrote (`fintualCertImport.ts`), known by the document
 * key of their evidence. The certificado states what settled in the goal; the goal's mail also states where
 * the pesos came from and the day they moved. So a mail that arrives after the certificado takes the place of
 * the row the certificado wrote ({@link replaceableCertificadoRow}), and the ledger ends as it does when the
 * mail comes first. Rows of a person's `--apply` carry no key and are never replaced.
 */
import { addDaysIso, type BrokerNotification } from "nw-tracker-contracts";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { notificationEventYmd } from "./brokerNotifications.js";
import { db } from "./db.js";
import { heldByAPerson } from "./brokerMailTransfers.js";
import { fintualGoals } from "./fintualGoals.js";
import { fintualGoalAccountsNamed, fintualGoalNameKey, nameFintualGoalFromCertificado } from "./fintualNamedGoals.js";
import type { MovementEvidence } from "./flows/movementEvidence.js";
import { movementRecordsNaming } from "./movementWrites.js";

const KEY_PREFIX = "fintual-certificado|";

/** SQL: a document kind and key are those of a row an automatic certificado import wrote. */
export function certificadoRowDocumentSql(kind: string, key: string): string {
  return `(${kind} = 'broker_document' AND COALESCE(${key}, '') LIKE '${KEY_PREFIX}%')`;
}

/** SQL: the movement `alias` is a row an automatic certificado import wrote. */
export function certificadoRowSql(alias: string): string {
  return `EXISTS (SELECT 1 FROM flow_evidence ce WHERE ce.source_table = 'movements' AND ce.source_row_id = ${alias}.id AND ${certificadoRowDocumentSql("ce.source_kind", "ce.document_key")})`;
}

export function certificadoRowEvidence(goalId: string, ymd: string): MovementEvidence {
  return { kind: "broker_document", documentKey: `${KEY_PREFIX}${goalId}|${ymd}`, generatedNote: true };
}

/** Whether only the certificado is behind the row, and neither a person nor any record holds it. */
export function replaceableCertificadoRow(movementId: number): boolean {
  const written = db.prepare(`SELECT 1 FROM movements m WHERE m.id = ? AND m.account_id IS NOT NULL AND ${certificadoRowSql("m")}`).get(movementId) !== undefined;
  return written && !heldByAPerson(movementId, db) && movementRecordsNaming(movementId).length === 0;
}

/**
 * A certificado's row given back by a transfer it was paired into: the mail that found its money there kept its time
 * on the transfer, and with it the row would no longer give way to its mail ({@link replaceableCertificadoRow}).
 */
export function forgetMailOfCertificadoRow(movementId: number): void {
  if (db.prepare(`SELECT 1 FROM movements m WHERE m.id = ? AND ${certificadoRowSql("m")}`).get(movementId) === undefined) return;
  for (const table of ["movement_event_times", "broker_deposit_mail_claims"]) db.prepare(`DELETE FROM ${table} WHERE movement_id = ?`).run(movementId);
}

/** SQL: every row of a goal only the certificado wrote, the ones since paired with their bank line as they were: whether they were is a matter of which document came first. */
const CERTIFICADO_LEGS_SQL = `
  SELECT m.account_id, m.occurred_on, m.currency, m.amount_minor, m.units_delta FROM movements m WHERE m.account_id IS NOT NULL AND ${certificadoRowSql("m")}
  UNION ALL SELECT m.from_account_id, g.out_occurred_on, g.out_currency, g.out_amount_minor, g.out_units_delta
    FROM movement_mirror_merges g JOIN movements m ON m.id = g.transfer_movement_id WHERE ${certificadoRowDocumentSql("g.out_source_kind", "g.out_document_key")}
  UNION ALL SELECT m.to_account_id, g.in_occurred_on, g.in_currency, g.in_amount_minor, g.in_units_delta
    FROM movement_mirror_merges g JOIN movements m ON m.id = g.transfer_movement_id WHERE ${certificadoRowDocumentSql("g.in_source_kind", "g.in_document_key")}`;

/** The last day the certificado wrote a row of the account on; null when it wrote none. */
export function certificadoRowsRunThrough(accountId: number): string | null {
  return (db.prepare(`SELECT MAX(c.occurred_on) AS day FROM (${CERTIFICADO_LEGS_SQL}) c WHERE c.account_id = ?`).get(accountId) as { day: string | null }).day;
}

/**
 * The names of a batch's goal mails that no account carries and the certificado's rows prove: every flow the
 * mails state under the name (pesos, cuotas, day) that the certificado covers is a row it wrote on one and the
 * same goal. Kept as that goal's before the mails are planned, so that they book on it.
 */
export function learnGoalNamesFromCertificadoRows(notifications: readonly BrokerNotification[]): void {
  const flows = new Map<string, { name: string; legs: { amount: number; units: number; day: string }[] }>();
  const add = (n: BrokerNotification, name: string | null | undefined, amount: number | null, units: string | null, sign: 1 | -1) => {
    if (name == null || amount == null || units == null) return;
    const key = fintualGoalNameKey(name);
    const of = flows.get(key) ?? { name, legs: [] };
    of.legs.push({ amount: sign * Math.round(amount), units: Number(units), day: notificationEventYmd(n) });
    flows.set(key, of);
  };
  for (const n of notifications) {
    if (n.kind === "goal_investment") for (const a of n.allocations ?? []) add(n, a.goal_name, a.amount, a.units, 1);
    if (n.kind === "goal_transfer" || n.kind === "withdrawal_paid") add(n, n.goal_name, n.amount, n.units, -1);
  }
  const rows = db.prepare(
    `SELECT c.account_id, c.units_delta FROM (${CERTIFICADO_LEGS_SQL}) c WHERE c.currency = 'clp' AND c.amount_minor = ? AND c.occurred_on BETWEEN ? AND ?`
  );
  for (const { name, legs } of flows.values()) {
    if (fintualGoalAccountsNamed(name).length > 0) continue;
    const goals = legs.map(({ amount, units, day }) => {
      const near = rows.all(amount, addDaysIso(day, -BROKER_SETTLEMENT_WINDOW_DAYS), addDaysIso(day, BROKER_SETTLEMENT_WINDOW_DAYS)) as { account_id: number; units_delta: number | null }[];
      return { day, accounts: new Set(near.filter((r) => r.units_delta != null && Math.abs(Math.abs(r.units_delta) - units) < 0.0001).map((r) => r.account_id)) };
    });
    const [account, ...others] = new Set(goals.flatMap((g) => [...g.accounts]));
    if (account == null || others.length > 0) continue;
    const through = certificadoRowsRunThrough(account) ?? "";
    if (goals.some((g) => g.accounts.size === 0 && g.day <= through)) continue;
    const goal = fintualGoals().find((g) => (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(g.importKey) as { id: number } | undefined)?.id === account);
    if (goal) nameFintualGoalFromCertificado(goal.goalId, name);
  }
}
