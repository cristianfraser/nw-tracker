/**
 * Which bank lines are a broker's, by what the bank printed on them. The one rule for a broker's
 * money whichever document comes first:
 *
 *  - a mail looking for its line among the rows on file (`brokerDepositCheckingLines.ts`,
 *    `fintualWithdrawalPairing.ts`) and a hand-made transfer looking for its row;
 *  - a cartola's or a listing's rows looking for the transfer a mail already wrote (`transferLegAssignment.ts`).
 *
 * Amount and day say which lines fit. Among those, a line that prints the broker
 * (`broker_bank_identities`: its RUT, or its name when the bank printed no RUT) is the broker's before
 * any that does not, and a line that prints another broker never is. A line that prints anybody else, or
 * nobody, decides nothing: a deposit may go through a payment processor and a broker may pay from
 * another company. So with no line naming the broker, several that fit are still for a person.
 */
import { foldAccents } from "nw-tracker-contracts";
import type { BrokerSlug } from "./brokerSlug.js";
import { printedCounterpart, type BankCounterpart } from "./bankCounterpart.js";
import { db } from "./db.js";
import { fintualGoalAccountIds } from "./fintualNamedGoals.js";

/** The broker a printed counterpart is, or null. A RUT decides alone: a name beside another RUT says nothing. */
function brokerOfCounterpart(c: BankCounterpart | null): BrokerSlug | null {
  if (c == null) return null;
  if (c.rut != null) {
    const row = db.prepare(`SELECT broker FROM broker_bank_identities WHERE kind = 'rut' AND value = ?`).get(c.rut) as { broker: BrokerSlug } | undefined;
    return row?.broker ?? null;
  }
  const printed = foldAccents(c.name ?? "").toUpperCase();
  const names = db.prepare(`SELECT broker, value FROM broker_bank_identities WHERE kind = 'name'`).all() as { broker: BrokerSlug; value: string }[];
  const hits = new Set(names.filter((n) => printed === n.value || printed.startsWith(`${n.value} `)).map((n) => n.broker));
  return hits.size === 1 ? [...hits][0]! : null;
}

/** The broker a bank row that is not on file yet prints, from its description. */
export function brokerPrintedIn(description: string): BrokerSlug | null {
  return brokerOfCounterpart(printedCounterpart(description));
}

/** The broker a bank row on file prints (`bank_row_counterparts`). */
export function brokerPrintedOn(movementId: number): BrokerSlug | null {
  const c = db.prepare(`SELECT rut, name FROM bank_row_counterparts WHERE movement_id = ?`).get(movementId) as BankCounterpart | undefined;
  return brokerOfCounterpart(c ?? null);
}

/** {@link brokerPrintedOn} for every bank row on file that prints a broker: each counterpart is judged once, however many rows print it. */
export function brokersPrintedOnFile(): Map<number, BrokerSlug> {
  const judged = new Map<string, BrokerSlug | null>();
  const out = new Map<number, BrokerSlug>();
  for (const { movement_id, ...c } of db.prepare(`SELECT movement_id, rut, name FROM bank_row_counterparts`).all() as (BankCounterpart & { movement_id: number })[]) {
    const key = c.rut ?? `name:${c.name}`;
    let broker = judged.get(key);
    if (broker === undefined) judged.set(key, (broker = brokerOfCounterpart(c)));
    if (broker != null) out.set(movement_id, broker);
  }
  return out;
}

/** Whether a line printing `printed` may be money of `broker` (null: the other side is no broker's account). */
export function lineMayBeOf(printed: BrokerSlug | null, broker: BrokerSlug | null): boolean {
  return printed == null || broker == null || printed === broker;
}

/** Of the lines on file that fit a broker's money, the ones left to choose from. */
export function linesLeftFor<T extends { id: number }>(lines: readonly T[], broker: BrokerSlug | null): T[] {
  if (broker == null) return [...lines];
  const printed = new Map(lines.map((l) => [l.id, brokerPrintedOn(l.id)]));
  const possible = lines.filter((l) => lineMayBeOf(printed.get(l.id) ?? null, broker));
  const named = possible.filter((l) => printed.get(l.id) === broker);
  return named.length > 0 ? named : possible;
}

/** The broker each account a bank wire can reach belongs to: its cash accounts, and Fintual's goals. */
export function brokerByAccount(): Map<number, BrokerSlug> {
  const out = new Map<number, BrokerSlug>();
  for (const id of fintualGoalAccountIds()) out.set(id, "fintual");
  const cash = db
    .prepare(
      `SELECT r.account_id, i.broker FROM account_roles r
       JOIN (SELECT DISTINCT broker FROM broker_bank_identities) i ON substr(r.param, 1, length(i.broker) + 1) = i.broker || '|'
       WHERE r.role = 'broker_cash'`
    )
    .all() as { account_id: number; broker: BrokerSlug }[];
  for (const r of cash) out.set(r.account_id, r.broker);
  return out;
}
