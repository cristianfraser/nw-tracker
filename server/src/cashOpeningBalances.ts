/**
 * A broker cash account that spends money it never received on file. A broker's mails begin where
 * the mailbox begins, so the money can have reached the broker before the oldest funding document:
 * a purchase or a withdrawal then spends more than the documents on file brought in. This is the
 * cash twin of `positionOpeningHoldings.ts` (shares held before the first document), with the same
 * rules and the same order of sources; it has its own table because money is a whole number of its
 * currency's coins and its proof is a day's balance, not a movement.
 *
 * **The balance never goes negative.** What the account held before is a `cash_opening_balances`
 * row and one movement on the account, kind `opening_balance` ({@link FLOW_KIND_OPENING_BALANCE}),
 * dated the account's first day on file. Its size comes from the best source there is (`basis`): a
 * person's entry (`manual`), else what the broker's signed-in read states less the movements on
 * file (`broker_read`), else the least the documents prove (`implied`: the largest amount by which
 * the account's balance at the end of a day falls below zero without it). What it cost in pesos and
 * when it was bought are unknown unless a person stated both: the foreign-currency lots carry it as
 * a lot of unknown cost (`foreignCashLotWalk.ts`), and a tax result that consumes it has no figure.
 *
 * **Everything is derived** ({@link settleCashOpening}): the account's movements, the person's
 * entry and the broker's stated cash decide the row and its entry, whatever order the documents
 * arrived in and however often it runs. A funding document that arrives later lowers the shortfall
 * or ends it, and the row shrinks or is deleted with its entry in the same transaction: the ledger
 * is then the one of an install that always had the document. A person's entry that states a day
 * is replaced by a document that brings in the same amount on that day; one without a day is never
 * matched by guess and stays until the person removes it.
 *
 * **Money known to wait is not money from before.** What the broker's documents say arrived and nothing booked
 * yet (`brokerUnbookedCash.ts`) counts as arrived when a shortfall is measured: only what it cannot cover is proven,
 * and nothing is once an arrival states no amount. When it books, the same balance follows from the movements.
 *
 * Days, not times: a day may spend what arrives on it (the lot walk runs a day's arrivals first).
 */
import { accountsWithRole, storedRolesOfAccount } from "./accountRoles.js";
import { accountCashCurrency } from "./cashCurrency.js";
import { dropBookedCash, unbookedCashOf, type UnbookedCashCoins } from "./brokerUnbookedCash.js";
import { db } from "./db.js";
import { currencyMinorDigits, fromMinorIn, HOME_CURRENCY, isHomeCurrency, roundToMinorIn, toMinorIn } from "./displayUnits.js";
import { InputError } from "./inputError.js";
import { minorAmountSql } from "./moneySql.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { listMovementRowsForAccount, signedClpDeltaForAccountMovement, signedNativeDeltaForAccountMovement } from "./movementTransfer.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { GENERATED_EVIDENCE } from "./flows/movementEvidence.js";

export type CashOpeningBasis = "implied" | "broker_read" | "manual";

export type CashOpeningBalance = {
  id: number;
  account_id: number;
  currency: string;
  first_day: string;
  shortfall_day: string | null;
  basis: CashOpeningBasis;
  /** The balance counted, in the account's currency. */
  amount: number;
  movement_id: number | null;
  manual_amount: number | null;
  manual_acquired_on: string | null;
  manual_cost: number | null;
  manual_cost_currency: string | null;
  broker_amount: number | null;
  broker_read_day: string | null;
  closed_by: "broker_read" | "manual" | null;
  closed_at: string | null;
};

const COLUMNS_SQL = `c.id, c.account_id, c.currency, c.first_day, c.shortfall_day, c.basis, ${minorAmountSql("c.amount_minor", "c.currency")} AS amount, c.movement_id,
  ${minorAmountSql("c.manual_amount_minor", "c.currency")} AS manual_amount, c.manual_acquired_on,
  ${minorAmountSql("c.manual_cost_minor", "c.manual_cost_currency")} AS manual_cost, c.manual_cost_currency,
  ${minorAmountSql("c.broker_amount_minor", "c.currency")} AS broker_amount, c.broker_read_day, c.closed_by, c.closed_at`;

/** The account's opening-balance row, open or closed; null when its documents fund everything it spent. */
export function cashOpeningBalance(accountId: number): CashOpeningBalance | null {
  return (
    (db.prepare(`SELECT ${COLUMNS_SQL} FROM cash_opening_balances c WHERE c.account_id = ?`).get(accountId) as CashOpeningBalance | undefined) ?? null
  );
}

/**
 * Every account a person still has something to state for, by account: its earlier balance is only
 * bounded, or it is foreign money with no purchase day or no pesos paid (the broker's read states an
 * amount, never a cost; an entry by hand may predate the rule that requires both).
 */
export function cashOpeningsToComplete(): CashOpeningBalance[] {
  const rows = db.prepare(`SELECT ${COLUMNS_SQL} FROM cash_opening_balances c ORDER BY c.account_id`).all() as CashOpeningBalance[];
  return rows.filter((c) => c.closed_at == null || !cashOpeningCostKnown(c));
}

/** Whether a row carries the day its money was bought and what was paid for it: both, from a person. */
function costKnown(row: Pick<CashOpeningBalance, "basis" | "manual_acquired_on" | "manual_cost">): boolean {
  return row.basis === "manual" && row.manual_acquired_on != null && row.manual_cost != null;
}

/**
 * What the money of an opening entry cost, when a person stated it: the pesos paid, for the lot
 * walks (`foreignCashTaxLotEvents.ts`, `foreignCashCostLots.ts`). Null: the cost is unknown.
 * Throws for a movement that is no row's entry.
 */
export function cashOpeningEntryCostClp(movementId: number): number | null {
  const row = db.prepare(`SELECT ${COLUMNS_SQL} FROM cash_opening_balances c WHERE c.movement_id = ?`).get(movementId) as CashOpeningBalance | undefined;
  // A foreign account's statement printed what it opened with, never what it cost (`foreignAccountStatements.ts`).
  if (row == null && db.prepare(`SELECT 1 FROM foreign_account_statements WHERE opening_movement_id = ?`).get(movementId) != null) return null;
  if (row == null) throw new Error(`opening entry ${movementId} belongs to no cash_opening_balances row`);
  if (!costKnown(row)) return null;
  if (row.manual_cost_currency == null || !isHomeCurrency(row.manual_cost_currency)) {
    throw new Error(`cash opening of account ${row.account_id}: its cost is in ${row.manual_cost_currency ?? "no currency"}, not pesos`);
  }
  return row.manual_cost;
}

/** The broker a cash account is the cash of (`broker_cash` «<broker>|<currency>»); null for any other account. */
export function brokerOfCashAccount(accountId: number | null): string | null {
  if (accountId == null) return null;
  const role = storedRolesOfAccount(accountId).find((r) => r.role === "broker_cash");
  return role?.param.split("|")[0] ?? null;
}

/** The cash accounts of `broker` (every broker's when omitted), found by their role. */
export function brokerCashAccountIds(broker?: string): number[] {
  return accountsWithRole("broker_cash").filter((id) => broker === undefined || brokerOfCashAccount(id) === broker);
}

/**
 * The currency a broker cash account's ledger holds: the one its role declares («<broker>|<currency>»).
 * Throws for an account that is no broker's cash, and for one whose cash ledger holds another currency.
 */
function ledgerCurrency(accountId: number): string {
  const role = storedRolesOfAccount(accountId).find((r) => r.role === "broker_cash");
  const currency = role?.param.split("|")[1];
  if (currency == null || currency === "") throw new Error(`cash opening: account ${accountId} is no broker's cash account`);
  const held = accountCashCurrency(accountId);
  if (held != null && held !== currency) {
    throw new Error(`cash opening: account ${accountId} is a broker's ${currency.toUpperCase()} cash but its ledger holds ${held.toUpperCase()}`);
  }
  return currency;
}

type DayNet = { day: string; minor: number };

type Wanted = {
  /** The account's first movement on file. */
  firstDay: string | null;
  /** The least the documents prove was held before: Σ of each day's shortfall. */
  implied: number;
  shortfallDay: string | null;
  days: DayNet[];
  /** Each movement's own effect, for the match of a person's dated entry. */
  moves: { day: string; minor: number }[];
  /** What the broker's documents say moved and nothing booked yet. */
  unbooked: UnbookedCashCoins[];
};

/** Each movement's own effect on the account, in coins of `currency`; its opening entry is none. */
function movesOf(accountId: number, currency: string): { id: number; day: string; minor: number; flow_kind: string | null }[] {
  const home = isHomeCurrency(currency);
  return listMovementRowsForAccount(accountId).flatMap((r) => {
    if (r.flow_kind === FLOW_KIND_OPENING_BALANCE) return [];
    const delta = home ? signedClpDeltaForAccountMovement(r, accountId) : signedNativeDeltaForAccountMovement(r, accountId, currency);
    const minor = roundToMinorIn(delta, currency);
    return minor === 0 ? [] : [{ id: r.id, day: r.occurred_on, minor, flow_kind: r.flow_kind ?? null }];
  });
}

/** What the account's own movements prove, in coins of `currency`, with `opening` (on its day) counted as held. */
function evidenceOf(accountId: number, currency: string, opening: { minor: number; day: string } | null): Wanted {
  const byDay = new Map<string, number>();
  const moves = movesOf(accountId, currency);
  for (const m of moves) byDay.set(m.day, (byDay.get(m.day) ?? 0) + m.minor);
  const days = [...byDay.entries()].map(([day, minor]) => ({ day, minor })).sort((a, b) => a.day.localeCompare(b.day));
  const broker = brokerOfCashAccount(accountId);
  if (broker == null) throw new Error(`cash opening: account ${accountId} is no broker's cash account`);
  const unbooked = unbookedCashOf(broker, currency);
  const arrivals = unbooked.filter((u) => u.direction === "in");
  let arrived = 0;
  let running = 0;
  let implied = 0;
  let shortfallDay: string | null = null;
  let openingCounted = opening == null;
  for (const d of days) {
    if (!openingCounted && opening != null && opening.day <= d.day) {
      running += opening.minor;
      openingCounted = true;
    }
    for (; arrived < arrivals.length && arrivals[arrived]!.day <= d.day; arrived += 1) running += arrivals[arrived]!.minor ?? Infinity;
    running += d.minor;
    if (running + implied >= 0) continue;
    implied = -running;
    shortfallDay ??= d.day;
  }
  return { firstDay: days[0]?.day ?? null, implied, shortfallDay, days, moves, unbooked };
}

type Entry = { minor: number; day: string };

const stmtEntry = db.prepare(`SELECT id, occurred_on, amount_minor, currency FROM movements WHERE id = ?`);

/** Writes the opening entry as wanted, touching nothing when it already is; returns its movement (null for none). */
function writeEntry(accountId: number, currency: string, currentId: number | null, wanted: Entry | null): number | null {
  const current =
    currentId == null ? null : ((stmtEntry.get(currentId) as { id: number; occurred_on: string; amount_minor: number; currency: string } | undefined) ?? null);
  if (current != null && wanted != null && current.occurred_on === wanted.day && current.amount_minor === wanted.minor && current.currency === currency) {
    return current.id;
  }
  if (current != null) deleteMovements([current.id]);
  if (wanted == null) return null;
  return insertMovement({
    accountId,
    amount: fromMinorIn(wanted.minor, currency),
    currency,
    occurredOn: wanted.day,
    note: "Balance held before the first document on file",
    flowKind: FLOW_KIND_OPENING_BALANCE,
    evidence: GENERATED_EVIDENCE,
  });
}

/**
 * The opening the broker's read states: its cash on `readDay` less what the documents moved through that day, booked or
 * not; null when they hold more, or when one that is not booked states no amount.
 */
function brokerStatedOpening({ days, unbooked }: Pick<Wanted, "days" | "unbooked">, brokerMinor: number, readDay: string): number | null {
  let known = days.filter((d) => d.day <= readDay).reduce((s, d) => s + d.minor, 0);
  for (const u of unbooked) {
    if (u.day > readDay) continue;
    if (u.minor == null) return null;
    known += u.direction === "in" ? u.minor : -u.minor;
  }
  const opening = brokerMinor - known;
  return opening < 0 ? null : opening;
}

const CLEAR_MANUAL_SQL = `UPDATE cash_opening_balances SET manual_amount_minor = NULL, manual_acquired_on = NULL, manual_cost_minor = NULL, manual_cost_currency = NULL`;

/**
 * Derives the account's opening balance from its movements, the person's entry and the broker's
 * stated cash, and writes the row and its entry where they differ. Returns the row (null when the
 * documents fund everything the account spent and no person stated an earlier balance).
 */
export function settleCashOpening(accountId: number): CashOpeningBalance | null {
  return db.transaction((): CashOpeningBalance | null => {
    const currency = ledgerCurrency(accountId);
    let existing = cashOpeningBalance(accountId);
    if (existing != null && existing.currency !== currency) {
      throw new Error(`cash opening: account ${accountId} holds ${currency}, its row ${existing.currency}`);
    }
    const broker = brokerOfCashAccount(accountId);
    if (broker != null) dropBookedCash(broker, currency, () => movesOf(accountId, currency));
    const bare = evidenceOf(accountId, currency, null);

    // A document that brings in the same amount on the day the person stated is that money: the entry goes.
    if (existing?.manual_amount != null && existing.manual_acquired_on != null) {
      const stated = toMinorIn(existing.manual_amount, currency);
      if (bare.moves.some((m) => m.day === existing!.manual_acquired_on && m.minor === stated)) {
        db.prepare(`${CLEAR_MANUAL_SQL} WHERE id = ?`).run(existing.id);
        existing = cashOpeningBalance(accountId);
      }
    }

    // The documents fund every day and the person stated nothing: no row. One left from before goes with
    // its entry (the funding document arrived), so the ledger is the one of an install that never lacked it.
    if (bare.implied === 0 && existing?.manual_amount == null) {
      if (existing != null) {
        writeEntry(accountId, currency, existing.movement_id, null);
        db.prepare(`DELETE FROM cash_opening_balances WHERE id = ?`).run(existing.id);
      }
      return null;
    }

    const manualMinor = existing?.manual_amount != null ? toMinorIn(existing.manual_amount, currency) : null;
    const manualDay = existing?.manual_acquired_on ?? bare.firstDay ?? existing?.first_day ?? null;
    const manualHolds = manualMinor != null && manualDay != null && evidenceOf(accountId, currency, { minor: manualMinor, day: manualDay }).implied === 0;
    const brokerOpening =
      existing?.broker_amount != null && existing.broker_read_day != null
        ? brokerStatedOpening(bare, toMinorIn(existing.broker_amount, currency), existing.broker_read_day)
        : null;

    let basis: CashOpeningBasis;
    let entry: Entry;
    let closedBy: CashOpeningBalance["closed_by"];
    if (manualHolds && manualMinor != null && manualDay != null) {
      // A person's amount that the documents do not contradict.
      basis = "manual";
      entry = { minor: manualMinor, day: manualDay };
      closedBy = "manual";
    } else if (bare.firstDay != null && brokerOpening != null && brokerOpening > 0 && brokerOpening >= bare.implied) {
      basis = "broker_read";
      entry = { minor: brokerOpening, day: bare.firstDay };
      closedBy = "broker_read";
    } else {
      if (bare.firstDay == null || bare.implied === 0) {
        // A person's entry the documents now contradict in full cannot happen with none on file.
        throw new Error(`cash opening: account ${accountId} has a person's entry and nothing that sizes its balance`);
      }
      basis = "implied";
      entry = { minor: bare.implied, day: bare.firstDay };
      closedBy = null;
    }

    if (existing == null) {
      db.prepare(
        `INSERT INTO cash_opening_balances (account_id, currency, first_day, shortfall_day, basis, amount_minor) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(accountId, currency, entry.day, bare.shortfallDay, basis, entry.minor);
      existing = cashOpeningBalance(accountId);
      if (existing == null) throw new Error(`cash opening: row of account ${accountId} was not written`);
    }
    const movementId = writeEntry(accountId, currency, existing.movement_id, entry);
    // Read again: deleting the old entry cleared the column, and SQLite may give the new entry the same id.
    const linked = (db.prepare(`SELECT movement_id FROM cash_opening_balances WHERE id = ?`).get(existing.id) as { movement_id: number | null }).movement_id;
    if (
      existing.first_day !== entry.day ||
      existing.shortfall_day !== bare.shortfallDay ||
      existing.basis !== basis ||
      toMinorIn(existing.amount, currency) !== entry.minor ||
      linked !== movementId ||
      existing.closed_by !== closedBy
    ) {
      db.prepare(
        `UPDATE cash_opening_balances
         SET first_day = ?, shortfall_day = ?, basis = ?, amount_minor = ?, movement_id = ?, closed_by = ?,
             closed_at = CASE WHEN ? IS NULL THEN NULL WHEN closed_by IS ? THEN closed_at ELSE datetime('now') END
         WHERE id = ?`
      ).run(entry.day, bare.shortfallDay, basis, entry.minor, movementId, closedBy, closedBy, closedBy, existing.id);
    }
    return cashOpeningBalance(accountId);
  })();
}

/** Every cash account of `broker`, settled; returns the rows that exist after. */
export function settleCashOpeningsOfBroker(broker: string): CashOpeningBalance[] {
  return brokerCashAccountIds(broker).flatMap((id) => settleCashOpening(id) ?? []);
}

/**
 * The broker's signed-in read states the account's cash on `readDay`: kept on the row of an account
 * that has one, and the row settled with it. An account with no row is left alone: its difference,
 * if any, is the balance check's.
 */
export function recordBrokerStatedCash(accountId: number, brokerCash: number, readDay: string): CashOpeningBalance | null {
  const existing = cashOpeningBalance(accountId);
  if (existing == null) return null;
  const minor = toMinorIn(brokerCash, existing.currency);
  if (existing.broker_amount == null || toMinorIn(existing.broker_amount, existing.currency) !== minor || existing.broker_read_day !== readDay) {
    db.prepare(`UPDATE cash_opening_balances SET broker_amount_minor = ?, broker_read_day = ? WHERE id = ?`).run(minor, readDay, existing.id);
  }
  return settleCashOpening(accountId);
}

/** A hand entry the person can fix: the route answers it as a 400. */
export class CashOpeningInputError extends InputError {}

export type CashOpeningByHand = {
  amount: number;
  /** The day the money was bought: required for an account in another currency than pesos (a tax lot needs its day and its cost). */
  acquired_on: string | null;
  /** The pesos paid for it: required for an account in another currency, refused for one in pesos. */
  cost: number | null;
};

/**
 * A person's entry of the money held before the documents begin. Refused when the account is no
 * broker's cash, when foreign money comes without its purchase day or the pesos paid, when pesos
 * come with a cost, when the day is after the first movement on file, or when the documents prove
 * more than stated.
 */
export function supplyCashOpeningByHand(accountId: number, input: CashOpeningByHand): CashOpeningBalance {
  return db.transaction((): CashOpeningBalance => {
    if (brokerOfCashAccount(accountId) == null) throw new CashOpeningInputError(`account ${accountId} is not a broker's cash account`);
    const currency = ledgerCurrency(accountId);
    if (!(input.amount > 0)) throw new CashOpeningInputError("the amount must be more than zero");
    const minor = roundToMinorIn(input.amount, currency);
    if (!(minor > 0) || Math.abs(fromMinorIn(minor, currency) - input.amount) > 1e-9) {
      throw new CashOpeningInputError(`the amount must be a whole number of ${currency.toUpperCase()}'s smallest coin`);
    }
    if (isHomeCurrency(currency)) {
      if (input.cost != null) throw new CashOpeningInputError("pesos have no cost in pesos: leave the cost empty");
    } else {
      if (input.acquired_on == null) throw new CashOpeningInputError(`acquired_on is required: the day the ${currency.toUpperCase()} were bought (YYYY-MM-DD)`);
      if (input.cost == null) throw new CashOpeningInputError(`cost is required: the pesos paid for the ${currency.toUpperCase()}`);
    }
    if (input.cost != null && roundToMinorIn(input.cost, HOME_CURRENCY) !== input.cost * 10 ** currencyMinorDigits(HOME_CURRENCY)) {
      throw new CashOpeningInputError("the cost must be a whole number of pesos");
    }
    const bare = evidenceOf(accountId, currency, null);
    if (input.acquired_on != null && bare.firstDay != null && input.acquired_on > bare.firstDay) {
      throw new CashOpeningInputError(`the day must be on or before ${bare.firstDay}, the first movement on file`);
    }
    // Settling would take that document for this money and drop the entry without a word.
    if (input.acquired_on != null && bare.moves.some((m) => m.day === input.acquired_on && m.minor === minor)) {
      throw new CashOpeningInputError(`a document on file already brings in that amount on ${input.acquired_on}: it is that money`);
    }
    const day = input.acquired_on ?? bare.firstDay;
    if (day == null) throw new CashOpeningInputError("the account has no movement on file: state the day the money was held from");
    if (evidenceOf(accountId, currency, { minor, day }).implied > 0) {
      throw new CashOpeningInputError(
        `the documents on file prove at least ${fromMinorIn(bare.implied, currency)} ${currency.toUpperCase()} was held: state at least that much`
      );
    }
    db.prepare(
      `INSERT INTO cash_opening_balances (account_id, currency, first_day, shortfall_day, basis, amount_minor) VALUES (?, ?, ?, ?, 'manual', ?)
       ON CONFLICT (account_id) DO NOTHING`
    ).run(accountId, currency, day, bare.shortfallDay, minor);
    db.prepare(
      `UPDATE cash_opening_balances SET manual_amount_minor = ?, manual_acquired_on = ?, manual_cost_minor = ?, manual_cost_currency = ? WHERE account_id = ?`
    ).run(minor, input.acquired_on, input.cost != null ? toMinorIn(input.cost, HOME_CURRENCY) : null, input.cost != null ? HOME_CURRENCY : null, accountId);
    const row = settleCashOpening(accountId);
    if (row == null) throw new Error(`cash opening: account ${accountId} has no row after a hand entry`);
    return row;
  })();
}

/** Removes the person's entry: the row goes back to what the documents and the broker's read state. */
export function removeCashOpeningByHand(accountId: number): CashOpeningBalance | null {
  return db.transaction(() => {
    if (brokerOfCashAccount(accountId) == null) throw new CashOpeningInputError(`account ${accountId} is not a broker's cash account`);
    db.prepare(`${CLEAR_MANUAL_SQL} WHERE account_id = ?`).run(accountId);
    return settleCashOpening(accountId);
  })();
}

/** Whether the row's money has a cost the tax pages can use (always true for pesos, which need none). */
export function cashOpeningCostKnown(row: CashOpeningBalance): boolean {
  return isHomeCurrency(row.currency) || costKnown(row);
}
