/**
 * The transfers the app paired by itself (`namedCounterpartPairs.ts`) from a row of the certificado and a bank
 * line, met by the mail of the same money. The certificado says what settled in the goal; the mail also says
 * where the pesos came from and when they moved, so a certificado row gives way to it (`fintualCertificadoRows.ts`).
 * Paired before the mail was read, the row is inside a transfer: the mail would only find its money on file, and
 * the ledger would depend on which document came first. So the pairs a mail may be of are taken apart before the
 * plan, and stay so where the plan books the goal's end; any other is left as it was, its ids included.
 *
 * Kept as they are: a transfer a person filed something on, and one another record names.
 */
import { addDaysIso, type BrokerNotification } from "nw-tracker-contracts";
import { giveBackAutomaticPair, type AutomaticTransfer } from "./automaticMirrorSettle.js";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { heldByAPerson } from "./brokerMailTransfers.js";
import { notificationEventYmd } from "./brokerNotifications.js";
import { db } from "./db.js";
import { certificadoRowDocumentSql } from "./fintualCertificadoRows.js";
import type { FintualPlannedMovement } from "./fintualPlannedMovement.js";
import { mergedMirrorLegs } from "./mergedMirrorLegs.js";
import { loadPairingContext } from "./movementMirrorPairs.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";

type CertificadoPair = AutomaticTransfer & { goal_side: "out" | "in"; amount: number };

/** The automatic pairs one of whose rows only the certificado wrote. */
function certificadoPairs(): CertificadoPair[] {
  const sides = db
    .prepare(
      `SELECT g.transfer_movement_id AS id, IIF(${certificadoRowDocumentSql("g.out_source_kind", "g.out_document_key")}, 'out', 'in') AS goal_side
       FROM movement_mirror_merges g JOIN automatic_mirror_rules r ON r.transfer_movement_id = g.transfer_movement_id AND r.rule = 'named_counterpart'
       WHERE ${certificadoRowDocumentSql("g.out_source_kind", "g.out_document_key")} OR ${certificadoRowDocumentSql("g.in_source_kind", "g.in_document_key")}`
    )
    .all() as { id: number; goal_side: "out" | "in" }[];
  if (sides.length === 0) return [];
  const sideOf = new Map(sides.map((s) => [s.id, s.goal_side]));
  return mergedMirrorLegs(loadPairingContext().kindSlugFor, "named_counterpart").flatMap((m) => {
    const goal_side = sideOf.get(m.transfer);
    return goal_side == null ? [] : [{ transfer: m.transfer, out_day: m.out.occurred_on, in_day: m.in.occurred_on, goal_side, amount: Math.abs(m.out.amount) }];
  });
}

/** The pairs whose pesos a mail of the send states around one of their days. */
function pairsOfMails(events: readonly BrokerNotification[]): CertificadoPair[] {
  const pairs = certificadoPairs();
  if (pairs.length === 0) return [];
  const daysOf = new Map<number, string[]>();
  for (const n of events) {
    for (const amount of [n.amount, ...(n.allocations ?? []).map((a) => a.amount)]) {
      if (amount == null) continue;
      const key = Math.round(amount);
      daysOf.set(key, [...(daysOf.get(key) ?? []), notificationEventYmd(n)]);
    }
  }
  const near = (p: CertificadoPair, mailDay: string) =>
    [p.out_day, p.in_day].some((d) => mailDay >= addDaysIso(d, -BROKER_SETTLEMENT_WINDOW_DAYS) && mailDay <= addDaysIso(d, BROKER_SETTLEMENT_WINDOW_DAYS));
  return pairs.filter((p) => (daysOf.get(Math.round(p.amount)) ?? []).some((day) => near(p, day)) && !heldByAPerson(p.transfer, db));
}

/** A plan that leaves some of the pairs taken apart: they are kept, and the mails planned again. */
class LeavesPairsApart extends Error {
  constructor(readonly transfers: readonly number[]) {
    super("the plan books nothing in the place of some certificado rows");
  }
}

/** `plan`, with every pair one of `events` books the goal's end of taken apart. */
export function planWithCertificadoPairsApart<T extends { planned: readonly FintualPlannedMovement[] }>(events: readonly BrokerNotification[], plan: () => T): T {
  const kept = new Set<number>();
  const candidates = pairsOfMails(events);
  for (;;) {
    const open = candidates.filter((p) => !kept.has(p.transfer));
    if (open.length === 0) return plan();
    try {
      return db.transaction(() => {
        const rows = open.flatMap((p) => {
          const legs = giveBackAutomaticPair(p);
          return legs == null ? [] : [{ transfer: p.transfer, row: p.goal_side === "out" ? legs.restored_out_id : legs.restored_in_id }];
        });
        const planned = plan();
        const booked = new Set(
          planned.planned.flatMap((p) => (p.duplicate_of != null || p.requires_manual != null ? [] : [p.replaces_certificado_row, p.joins_goal_row, p.promote_goal_row ? p.promote_movement_id : undefined]))
        );
        const left = rows.filter((r) => !booked.has(r.row)).map((r) => r.transfer);
        if (left.length > 0) throw new LeavesPairsApart(left);
        if (rows.length > 0) console.log(`fintual: ${rows.length} pair(s) of a certificado row and a bank line taken apart, their mails book them`);
        return planned;
      })();
    } catch (e) {
      if (!(e instanceof LeavesPairsApart)) throw e;
      forgetRolledBackSavepoint();
      for (const t of e.transfers) kept.add(t);
    }
  }
}
