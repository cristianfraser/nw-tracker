import type { BrokerNotification } from "nw-tracker-contracts";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";
import { insertMovement } from "../movementWrites.js";

/**
 * Canonical `broker.notifications` rows for server tests, as ingest would send them after
 * reading the mail (server tests never import ingest's classifier). Every field the
 * notification does not state is null; message ids are unique per call unless given, and sort in the order of
 * the calls (they break ties between mails of one time).
 */
let seq = 0;

export function brokerNotification(
  n: Pick<BrokerNotification, "kind" | "subject" | "occurred_at"> & Partial<BrokerNotification>
): BrokerNotification {
  seq += 1;
  return {
    message_id: `<vitest-broker-${String(seq).padStart(6, "0")}-${Date.now()}@test>`,
    ticker: null,
    fund_name: null,
    goal_name: null,
    amount: null,
    gross_amount: null,
    currency: null,
    units: null,
    price: null,
    clp_amount: null,
    paid_to: null,
    ...n,
    occurred_at: new Date(n.occurred_at).toISOString(),
  };
}

/** «Pagamos tu retiro de 🏦 <goal>» paid to the bank, with the cuotas the body printed (or none). */
export function fintualRetiroPaid(o: {
  goal: string;
  amount_clp: number;
  units: string | null;
  at: string;
  message_id?: string;
  paid_to?: BrokerNotification["paid_to"];
  /** The account number the mail prints after «Destino Cuenta» (absent: the mail printed none). */
  destination_account?: string;
}): BrokerNotification {
  return brokerNotification({
    kind: "withdrawal_paid",
    subject: `Pagamos tu retiro de 🏦 ${o.goal}`,
    occurred_at: o.at,
    goal_name: o.goal,
    amount: o.amount_clp,
    currency: "clp",
    units: o.units,
    paid_to: o.paid_to ?? "bank",
    ...(o.destination_account ? { destination_account: o.destination_account } : {}),
    ...(o.message_id ? { message_id: o.message_id } : {}),
  });
}

/** Cuotas the goal bought long before the case, for its withdrawals to sell: a declared goal's ledger never goes below zero. */
export function goalBoughtLongAgo(accountId: number): number {
  insertMovement({ accountId, amount: 1_000_000, currency: "clp", occurredOn: "2090-01-02", note: "vitest bought long ago", unitsDelta: 1_000_000, evidence: APP_EVIDENCE });
  return accountId;
}
