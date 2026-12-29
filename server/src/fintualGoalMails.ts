/**
 * Fintual's fund mails → planned movements of its goals: «Invertimos tu …» (`goal_investment`),
 * «Movimos …» (`goal_transfer`) and the mails that only announce a deposit (`deposit_announced`).
 *
 * What the pesos did is the template's to say (`funded_from`), never the year's:
 * - **from the peso balance**: Fintual CLP → goal, with the cuotas the mail prints;
 * - **from a wire, one goal**: the checking line that is the wire becomes checking → goal
 *   (`brokerDepositCheckingLines.ts`, whose accounts are every checking member: the older wires left
 *   the cuenta vista). With no such line, or several, the goal's inflow is booked on the goal alone:
 *   its pesos and cuotas are facts, and which account they left is the mirror pairs' question;
 * - **from a wire, several goals**: one bank line cannot be two transfers, so the line becomes
 *   checking → Fintual CLP and each goal takes its part from there (on the goals alone with no line);
 * - **the State's APV bonus**: an inflow of the goal alone, `state_bonus`.
 *
 * «Movimos …» prints the cuotas sold and only the pesos bought. One row's units would count for both
 * goals, so it is two rows through Fintual CLP, the second without cuotas: they are never worked out.
 *
 * **One operation, one booking.** A deposit split over goals is mailed once per goal: mails of the same
 * printed minute and allocations are one. An announcement is covered by the investment, or the arrival,
 * of the same pesos within days; one that nothing follows is for a person. A deposit mail with no
 * amount takes its investment's only when a checking line of exactly those pesos says so too.
 *
 * **What is on file** is an inflow of the goal of the same pesos within the settlement window, or one of
 * any goal with the same cuotas too (Fintual lets a goal be renamed, and its old mails print the old
 * name). A row only the certificado wrote is replaced by its mail's. A declared goal has a ledger that must add
 * up: an investment that the certificado, or a history a person keeps, does not hold is for a person.
 */
import { addDaysIso, daysBetweenIso, type BrokerNotification, type GoalAllocation } from "nw-tracker-contracts";
import { accountOrNull, BROKER_SETTLEMENT_WINDOW_DAYS, fintualClpBalanceAccountId } from "./brokerAdapter.js";
import type { BrokerPlanRefusalCode } from "./brokerAccountsFromMail.js";
import { claimedMovementId, goalRowWaitsForLine } from "./brokerDepositCheckingLines.js";
import { brokerNotificationIsBookable, byMailTime, notificationEventYmd } from "./brokerNotifications.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { DEPOSIT_FLOW_KIND_STATE } from "./depositFlowKind.js";
import { eventTimeMessageId } from "./movementEventTimes.js";
import type { FintualPlannedMovement } from "./fintualPlannedMovement.js";
import { certificadoRowSql, certificadoRowsRunThrough, replaceableCertificadoRow } from "./fintualCertificadoRows.js";
import { loadExistingFlows } from "./fintualCertImport.js";
import { isDocumentGoalAccount } from "./fintualGoals.js";
import { fintualGoalAccountIds, fintualGoalAccountsNamed, fintualGoalNameCommand, fintualGoalNameKey, fintualGoalsNameMayMean, isFintualGoalKnownByNameOnly } from "./fintualNamedGoals.js";
import { claimLedgerRows, type LedgerCandidate } from "./matching/ledgerClaims.js";
import { minorAmountSql } from "./moneySql.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";

const GOAL_MAIL_KINDS: ReadonlySet<BrokerNotification["kind"]> = new Set(["goal_investment", "goal_transfer", "deposit_announced"]);

export function isFintualGoalMail(n: BrokerNotification): boolean {
  return GOAL_MAIL_KINDS.has(n.kind);
}

/** How long after a deposit was announced its investment may follow (a weekend and a holiday). */
const ANNOUNCED_TO_INVESTED_DAYS = 7;
/** How long pesos may wait in Fintual's balance: it returns a deposit nobody invests after 7 days, 10 in 2025. */
const BALANCE_WAIT_DAYS = 10;
/** How far apart two announcements of one deposit are dated (the question and its answer). */
const SAME_ANNOUNCEMENT_DAYS = 1;
/** Cuotas are printed to four decimals. */
export const FINTUAL_UNITS_TOLERANCE = 0.00005;

export type MailGoal = { account_id: number | null } | { requires_manual: string; code: BrokerPlanRefusalCode };

/**
 * The account a mail's goal name means: the one that carries it, or null when the mail is to create
 * it. Refused when two carry it, and when it may be another name of a tracked goal, until the person
 * says whose it is: a second account would split that goal's ledger.
 */
export function goalOfMail(name: string): MailGoal {
  const named = fintualGoalAccountsNamed(name);
  if (named.length > 1) {
    return { code: "goal_name_ambiguous", requires_manual: `${named.length} Fintual goal accounts are named "${name}" — the mail does not say which one it means` };
  }
  const mayMean = named.length === 0 ? fintualGoalsNameMayMean(name) : [];
  if (mayMean.length > 0) {
    return {
      code: "goal_name_unconfirmed",
      requires_manual:
        `"${name}" may be another name of ${mayMean.map((g) => `goal ${g.goalId} "${g.name}"`).join(" or of ")} — ` +
        `say so once: ${fintualGoalNameCommand(name)} --goal=<id> --apply (--own for a goal of its own)`,
    };
  }
  return { account_id: named[0] ?? null };
}

const samePesos = (a: number, b: number): boolean => Math.round(a) === Math.round(b);
const within = (from: string, to: string, days: number): boolean => to >= from && daysBetweenIso(from, to) <= days;

type Announcement = { n: BrokerNotification; day: string; used: boolean };
type Investment = { n: BrokerNotification; day: string; allocations: GoalAllocation[] };

function rowOf(n: BrokerNotification, day: string, amount: number): FintualPlannedMovement {
  return {
    source: n,
    occurred_on: day,
    from_account_id: null,
    to_account_id: null,
    account_id: null,
    amount,
    currency: "clp",
    counter_amount: null,
    counter_currency: null,
    create_account: null,
    units_delta: null,
    flow_kind: null,
    note: `Fintual · ${n.subject}`.slice(0, 300),
    duplicate_of: null,
    requires_manual: null,
  };
}

/** Mails that repeat an investment (same printed minute, same allocations) apart from the first of each. */
function withoutRepeats(investments: readonly Investment[]): { kept: Investment[]; repeats: BrokerNotification[] } {
  const seen = new Set<string>();
  const kept: Investment[] = [];
  const repeats: BrokerNotification[] = [];
  for (const inv of investments) {
    const key = inv.n.executed_at == null ? null : JSON.stringify([inv.n.executed_at, inv.allocations.map((a) => [a.goal_name && fintualGoalNameKey(a.goal_name), a.amount, a.units]).sort()]);
    if (key != null && seen.has(key)) {
      repeats.push(inv.n);
      continue;
    }
    if (key != null) seen.add(key);
    kept.push(inv);
  }
  return { kept, repeats };
}

/** Marks the announcements of `amount` nearest before `day` (every mail of that one deposit) as told by it. */
function claimAnnouncements(announcements: readonly Announcement[], amount: number, day: string, days: number, goalName: string | null): Announcement[] {
  const fits = announcements.filter((a) => !a.used && samePesos(a.n.amount!, amount) && within(a.day, day, days));
  // The goal can be changed after the assignment mail: one of another goal counts only when none names this one.
  const own = goalName == null ? fits : fits.filter((a) => a.n.goal_name == null || fintualGoalNameKey(a.n.goal_name) === fintualGoalNameKey(goalName));
  const pool = own.length > 0 ? own : fits;
  const latest = pool.reduce<string | null>((max, a) => (max == null || a.day > max ? a.day : max), null);
  if (latest == null) return [];
  const claimed = pool.filter((a) => daysBetweenIso(a.day, latest) <= SAME_ANNOUNCEMENT_DAYS);
  for (const a of claimed) a.used = true;
  return claimed;
}

/** Rows of the pesos that touch one of the goals; last parameter: a single-leg row's sign. */
const stmtGoalRows = (goalIds: readonly number[]) =>
  db.prepare(
    `SELECT id, occurred_on, account_id, from_account_id, to_account_id, units_delta FROM movements
     WHERE currency = 'clp' AND ROUND(ABS(${minorAmountSql("amount_minor", "currency")})) = ROUND(?) AND occurred_on BETWEEN ? AND ?
       AND (account_id IN (${goalIds.join(",")}) OR from_account_id IN (${goalIds.join(",")}) OR to_account_id IN (${goalIds.join(",")}))
       AND (account_id IS NULL OR (amount_minor > 0) = ?)`
  );

type GoalRow = { id: number; occurred_on: string; account_id: number | null; from_account_id: number | null; to_account_id: number | null; units_delta: number | string | null };

/** The rows on file that move these pesos into (or out of) a goal around the day. */
function goalRowsOnFile(side: "in" | "out", amount: number, day: string, accountIds: readonly number[]): { row: GoalRow; account_id: number }[] {
  if (accountIds.length === 0) return [];
  const rows = stmtGoalRows(accountIds).all(
    amount,
    addDaysIso(day, -BROKER_SETTLEMENT_WINDOW_DAYS),
    addDaysIso(day, BROKER_SETTLEMENT_WINDOW_DAYS),
    side === "in" ? 1 : 0
  ) as GoalRow[];
  return rows.flatMap((row) => {
    const account_id = row.account_id ?? (side === "in" ? row.to_account_id : row.from_account_id);
    return account_id != null && accountIds.includes(account_id) ? [{ row, account_id }] : [];
  });
}

/** What may already stand for these pesos of the goal: its own rows, or another goal's with the same cuotas. */
function goalCandidates(side: "in" | "out", amount: number, units: string | null, day: string, goalAccountId: number | null): LedgerCandidate[] {
  return goalRowsOnFile(side, amount, day, fintualGoalAccountIds())
    .filter(({ row, account_id }) =>
      account_id === goalAccountId || (units != null && row.units_delta != null && Math.abs(Math.abs(Number(row.units_delta)) - Number(units)) < FINTUAL_UNITS_TOLERANCE)
    )
    .map(({ row }) => ({ id: row.id, distance: Math.abs(daysBetweenIso(day, row.occurred_on)) + (isAnotherCertificadoRow(row, units) ? BROKER_SETTLEMENT_WINDOW_DAYS : 0) }));
}

/** A row of the certificado with other cuotas than the mail's: another flow of the same pesos, taken only when no row has them. */
const isAnotherCertificadoRow = (row: GoalRow, units: string | null): boolean =>
  units != null && row.units_delta != null && Math.abs(Math.abs(Number(row.units_delta)) - Number(units)) >= FINTUAL_UNITS_TOLERANCE && replaceableCertificadoRow(row.id);

/** `ofPerson`: only the rows no mail and no automatic certificado import explains. */
const historyAround = (ofPerson: boolean) => {
  const rows = `SELECT 1 FROM movements m WHERE ? IN (m.account_id, m.from_account_id, m.to_account_id)
    ${ofPerson ? `AND NOT EXISTS (SELECT 1 FROM movement_event_times t WHERE t.movement_id = m.id) AND NOT ${certificadoRowSql("m")}` : ""}`;
  return db.prepare(`SELECT EXISTS (${rows} AND m.occurred_on < ?) AS before, EXISTS (${rows} AND m.occurred_on > ?) AS after`);
};
const stmtHistoryAround = historyAround(false);
const stmtPersonsHistoryAround = historyAround(true);

/** Whether a declared goal's ledger runs through the day: what it lacks there is a mismatch, not a mail to book. */
function declaredHistoryRunsThrough(goalAccountId: number | null, day: string): boolean {
  if (goalAccountId == null || isFintualGoalKnownByNameOnly(goalAccountId)) return false;
  const documents = isDocumentGoalAccount(goalAccountId);
  // Its mails may arrive in any order: one missing between two others is no mismatch, unless the certificado covers its day.
  if (documents && day <= (certificadoRowsRunThrough(goalAccountId) ?? "")) return true;
  const r = (documents ? stmtPersonsHistoryAround : stmtHistoryAround).get(
    goalAccountId,
    addDaysIso(day, -BROKER_SETTLEMENT_WINDOW_DAYS),
    goalAccountId,
    addDaysIso(day, BROKER_SETTLEMENT_WINDOW_DAYS)
  ) as { before: number; after: number };
  return r.before === 1 && r.after === 1;
}

export const GOAL_HISTORY_MISMATCH = "the goal's movements on file run through that day and none is this one — compare it with the goal's certificado";

/** One goal's leg of a row before its ledger check. */
type GoalLeg = { row: FintualPlannedMovement; side: "in" | "out"; units: string | null; goal_account_id: number | null };

/** Puts the goal on the row: its account, or the name it is created by. */
function withGoal(row: FintualPlannedMovement, side: "in" | "out", name: string, apvRegime: "a" | "b" | null, units: string | null): GoalLeg {
  const goal = goalOfMail(name);
  if ("requires_manual" in goal) return { row: { ...row, ...goal, refused_goal: name }, side, units, goal_account_id: null };
  const leg = side === "in" ? "to" : "from";
  return {
    row: {
      ...row,
      units_delta: units,
      ...(side === "in" ? { to_account_id: goal.account_id } : { from_account_id: goal.account_id }),
      ...(goal.account_id == null ? { create_goal_account: { name, leg, apv_regime: apvRegime } } : {}),
    },
    side,
    units,
    goal_account_id: goal.account_id,
  };
}

/** A row whose goal takes the pesos from no account on file: a single-leg inflow of the goal. */
export function onGoalAlone(p: FintualPlannedMovement): FintualPlannedMovement {
  const { checking_line: _line, ...row } = p;
  return {
    ...row,
    from_account_id: null,
    to_account_id: null,
    account_id: p.to_account_id,
    ...(p.create_goal_account ? { create_goal_account: { ...p.create_goal_account, leg: "single" as const } } : {}),
  };
}

export type FintualGoalMailsPlan = {
  rows: FintualPlannedMovement[];
  /** Mails another one's rows stand for, whatever the checking lines say. */
  covered: BrokerNotification[];
  /** Every deposit straight to goals, on file or not: the days and accounts of its line, as the whole batch tells them. */
  deposits: FintualPlannedMovement[];
};

/**
 * Plans the goal mails of a batch. `events` is the whole batch: the arrivals («Recibimos tu depósito»)
 * tell which announcements and investments are already accounted for. `taken`: ledger rows the rest
 * of the batch stands for.
 */
export function planFintualGoalMails(events: readonly BrokerNotification[], taken: ReadonlySet<number>): FintualGoalMailsPlan {
  const bookable = events.filter(brokerNotificationIsBookable).sort(byMailTime);
  const investments = withoutRepeats(
    bookable.filter((n) => n.kind === "goal_investment").map((n) => ({ n, day: notificationEventYmd(n), allocations: n.allocations! }))
  );
  const covered = [...investments.repeats];
  const announcements: Announcement[] = bookable
    .filter((n) => n.kind === "deposit_announced")
    .map((n) => ({ n, day: notificationEventYmd(n), used: false }));
  const arrivals = bookable.filter((n) => n.kind === "deposit").map((n) => ({ n, day: notificationEventYmd(n), used: false }));

  const legs: GoalLeg[] = [];
  const funding: FintualPlannedMovement[] = [];
  const checking = listMovementBalanceCashAccountIds();
  const line = (occurredOn: string, windowEnd: string, ifNone: "goal_alone" | "drop") => ({
    account_ids: checking,
    occurred_on: occurredOn,
    window_end: windowEnd,
    if_none: ifNone,
  });
  const fundingRow = (n: BrokerNotification, day: string, amount: number, windowEnd: string): FintualPlannedMovement => ({
    ...rowOf(n, day, amount),
    to_account_id: fintualClpBalanceAccountId(),
    checking_line: line(day, windowEnd, "drop"),
  });

  const unfunded: Investment[] = [];
  for (const inv of investments.kept) {
    const { n, day, allocations } = inv;
    const fromBalance = n.funded_from === "broker_balance";
    // The announcements this investment completes: the question names the whole deposit, an assignment a goal's part.
    const told = fromBalance
      ? []
      : [
          ...claimAnnouncements(announcements, n.amount!, day, ANNOUNCED_TO_INVESTED_DAYS, allocations.length === 1 ? allocations[0]!.goal_name : null),
          ...(allocations.length > 1 ? allocations.flatMap((a) => claimAnnouncements(announcements, a.amount, day, ANNOUNCED_TO_INVESTED_DAYS, a.goal_name)) : []),
        ];
    const assigned = new Map(told.filter((a) => a.n.goal_name != null).map((a) => [fintualGoalNameKey(a.n.goal_name!), a.n]));
    const split = n.funded_from === "deposit" && allocations.length > 1;
    const own: GoalLeg[] = [];
    for (const a of allocations) {
      const row = rowOf(n, day, a.amount);
      const only = a.goal_name == null && assigned.size === 1 ? [...assigned.values()][0]! : null;
      const name = a.goal_name ?? only?.goal_name ?? null;
      const regime = a.apv_regime ?? only?.goal_apv_regime ?? null;
      if (name == null) {
        own.push({ row: { ...row, requires_manual: "the mail names no goal, and no assignment mail of the same pesos says which one" }, side: "in", units: a.units, goal_account_id: null });
        continue;
      }
      const leg = withGoal(row, "in", name, regime, a.units);
      if (leg.goal_account_id == null && leg.row.requires_manual == null && a.serie?.toUpperCase() === "APV" && regime == null) {
        leg.row = { ...leg.row, requires_manual: `the mail says the goal "${name}" is APV and not its régimen — create the goal's account by hand` };
      }
      if (n.funded_from === "state_bonus") leg.row = { ...onGoalAlone(leg.row), flow_kind: DEPOSIT_FLOW_KIND_STATE };
      else if (fromBalance || split) leg.row = { ...leg.row, from_account_id: fintualClpBalanceAccountId(), ...(split ? { split_deposit: true } : {}) };
      else leg.row = { ...leg.row, checking_line: line(told.reduce((min, t) => (t.day < min ? t.day : min), day), day, "goal_alone") };
      own.push(leg);
    }
    legs.push(...own);
    if (split) funding.push(fundingRow(n, told.reduce((min, t) => (t.day < min ? t.day : min), day), n.amount!, day));
    if (fromBalance) {
      const arrival = arrivals.find((a) => !a.used && samePesos(a.n.amount!, n.amount!) && within(a.day, day, BALANCE_WAIT_DAYS));
      if (arrival) {
        arrival.used = true;
        for (const leg of own) leg.row = { ...leg.row, funded_by: arrival.n.message_id };
      } else unfunded.push(inv);
    }
  }

  // An announced transfer that no arrival mail followed: its investment from the balance says it came.
  const stillUnfunded: Investment[] = [];
  for (const inv of unfunded) {
    const told = claimAnnouncements(announcements, inv.n.amount!, inv.day, BALANCE_WAIT_DAYS, null);
    if (told.length === 0) stillUnfunded.push(inv);
    else funding.push(fundingRow(told[0]!.n, told[0]!.day, inv.n.amount!, inv.day));
  }
  // An arrival mail whose body carried no amount, and the one investment that waits for a deposit.
  for (const n of events.filter((e) => e.kind === "deposit" && e.amount == null)) {
    const day = notificationEventYmd(n);
    const fits = stillUnfunded.filter((inv) => within(day, inv.day, BROKER_SETTLEMENT_WINDOW_DAYS));
    if (fits.length === 1) funding.push(fundingRow(n, day, fits[0]!.n.amount!, fits[0]!.day));
  }

  // An announced deposit may be on file as an inflow of a goal, or of the peso balance.
  const balance = accountOrNull(() => fintualClpBalanceAccountId());
  const holders = [...fintualGoalAccountIds(), ...(balance == null ? [] : [balance])];
  const announcedAlone: { a: Announcement; row: FintualPlannedMovement }[] = [];
  const today = chileCalendarTodayYmd();
  for (const a of announcements) {
    if (a.used || arrivals.some((d) => samePesos(d.n.amount!, a.n.amount!) && within(a.day, d.day, BALANCE_WAIT_DAYS))) {
      covered.push(a.n);
      continue;
    }
    // Its investment may still be on its way.
    if (daysBetweenIso(a.day, today) <= BALANCE_WAIT_DAYS) continue;
    announcedAlone.push({ a, row: rowOf(a.n, a.day, a.n.amount!) });
  }

  for (const n of bookable.filter((e) => e.kind === "goal_transfer")) {
    const day = notificationEventYmd(n);
    const through = fintualClpBalanceAccountId();
    const out = withGoal(rowOf(n, day, n.amount!), "out", n.goal_name!, n.goal_apv_regime ?? null, n.units!);
    out.row = { ...out.row, to_account_id: through };
    const into = withGoal(rowOf(n, day, n.amount!), "in", n.to_goal_name!, null, null);
    into.row = { ...into.row, from_account_id: through };
    legs.push(out, into);
  }

  // A mail's own row first, wherever the bank dated it: a nearer mail of the same pesos may not take it.
  const own = legs.map((l) => (l.row.checking_line ? claimedMovementId(l.row.source.message_id) : null));
  taken = new Set([...taken, ...own.flatMap((id) => id ?? [])]);
  const candidatesOf = (side: "in" | "out") =>
    legs.map((l, i) => (l.side !== side || l.row.requires_manual != null || own[i] != null ? null : goalCandidates(side, l.row.amount, l.units, l.row.occurred_on, l.goal_account_id)));
  // The two sides apart: one goal → goal row on file is both rows of its mail.
  const outflows = claimLedgerRows(candidatesOf("out"), taken);
  const inflows = claimLedgerRows(
    [
      ...candidatesOf("in"),
      ...announcedAlone.map(({ row }) =>
        goalRowsOnFile("in", row.amount, row.occurred_on, holders).map((r) => ({ id: r.row.id, distance: Math.abs(daysBetweenIso(row.occurred_on, r.row.occurred_on)) }))
      ),
    ],
    taken
  );
  // A row with a kind of its own (a state bonus) came from nowhere on file.
  const isSingleLeg = db.prepare(`SELECT 1 FROM movements WHERE id = ? AND account_id IS NOT NULL AND flow_kind IS NULL`);
  const isOnAccount = db.prepare(`SELECT 1 FROM movements WHERE id = ? AND account_id = ?`);
  const settled = legs.map((l, i): FintualPlannedMovement => {
    const onFile = own[i] ?? (l.side === "in" ? inflows : outflows)[i] ?? null;
    if (l.row.requires_manual != null) return l.row;
    if (onFile != null && replaceableCertificadoRow(onFile) && isOnAccount.get(onFile, l.goal_account_id) !== undefined) return { ...l.row, replaces_certificado_row: onFile };
    if (onFile != null) return { ...l.row, duplicate_of: onFile, ...(isSingleLeg.get(onFile) !== undefined ? { duplicate_is_single_leg: true } : {}) };
    if (declaredHistoryRunsThrough(l.goal_account_id, l.row.occurred_on)) return { ...l.row, requires_manual: GOAL_HISTORY_MISMATCH };
    return l.row;
  });
  // The rows of one mail are booked together or not at all: a part on file means the rest is there in another shape.
  const byMail = new Map<string, FintualPlannedMovement[]>();
  for (const row of settled) byMail.set(row.source.message_id, [...(byMail.get(row.source.message_id) ?? []), row]);
  const whole = settled.map((row) => {
    const siblings = byMail.get(row.source.message_id)!;
    if (row.duplicate_of != null || row.requires_manual != null || siblings.every((s) => s.duplicate_of == null && s.requires_manual == null)) return row;
    return { ...row, requires_manual: "another part of the same mail is on file already or could not be booked — enter this part by hand" };
  });
  const writes = new Set(whole.filter((r) => r.duplicate_of == null && r.requires_manual == null).map((r) => r.source.message_id));
  // Its parts on the goals alone wait for its line; one a person has settled waits for nothing.
  const waits = (messageId: string): boolean => (byMail.get(messageId) ?? []).every((r) => r.duplicate_of != null && r.duplicate_is_single_leg === true && goalRowWaitsForLine(r.duplicate_of));
  // The mail sent again stands for the deposit its first copy booked too, or only the parts would take the earlier copy's time.
  const bookedByCopy = (messageId: string): number | null => {
    const mails = new Set((byMail.get(messageId) ?? []).map((r) => (r.duplicate_of == null ? null : eventTimeMessageId(r.duplicate_of))));
    const [copy] = mails;
    return mails.size !== 1 || copy == null || copy === messageId ? null : claimedMovementId(copy);
  };
  const rows = [
    // A split deposit's own row is written with its goals' parts, never on its own.
    ...funding.flatMap((f): FintualPlannedMovement[] => {
      if (f.source.kind !== "goal_investment" || writes.has(f.source.message_id) || waits(f.source.message_id)) return [f];
      const onFile = bookedByCopy(f.source.message_id);
      if (onFile == null) return [];
      const { checking_line: _line, ...row } = f;
      return [{ ...row, duplicate_of: onFile }];
    }),
    ...whole,
    ...announcedAlone.flatMap(({ row }, i): FintualPlannedMovement[] => {
      const onFile = inflows[legs.length + i];
      // Only the certificado says it settled: its row takes no time from this mail, for the investment's own mail may still replace it.
      if (onFile != null && replaceableCertificadoRow(onFile)) {
        covered.push(row.source);
        return [];
      }
      return [onFile != null
        ? { ...row, duplicate_of: onFile }
        : { ...row, requires_manual: "the mail announces a deposit, and no mail on file states the goal and the cuotas it bought — enter it by hand on its goal" }];
    }),
  ];
  const deposits = [...legs.map((l) => l.row), ...funding].filter((r) => r.checking_line != null && r.source.kind === "goal_investment");
  return { rows, covered, deposits };
}

const GOAL_OVERDRAWN = "the goal's movements on file and in the mails bought fewer cuotas than it had sold by that day — import the goal's certificado";

/** The cuotas a row to be written moves in or out of the goal; null when it moves none, or restates a row that states them. */
function writtenCuotas(p: FintualPlannedMovement, goalAccountId: number): number | null {
  if (p.duplicate_of != null || p.requires_manual != null || p.promote_goal_row || p.units_delta == null) return null;
  if (p.from_account_id === goalAccountId) return -Math.abs(Number(p.units_delta));
  return p.to_account_id === goalAccountId || p.account_id === goalAccountId ? Number(p.units_delta) : null;
}

/**
 * Leaves for a person every sale that would take the ledger of a goal declared from documents below zero on some
 * day: it lacks a purchase, and no page can value such a goal (`fintualGoalUnits.ts`). A goal known by name alone
 * may go below, for nothing values it yet. The rows of one mail are refused together.
 */
export function refuseOverdrawnGoals(planned: readonly FintualPlannedMovement[]): FintualPlannedMovement[] {
  const refused = new Set<string>();
  const sellers = new Set(planned.flatMap((p) => (p.from_account_id != null && p.duplicate_of == null && p.requires_manual == null ? [p.from_account_id] : [])));
  for (const goal of fintualGoalAccountIds()) {
    if (!sellers.has(goal) || !isDocumentGoalAccount(goal)) continue;
    const superseded = new Set(planned.flatMap((p) => (p.duplicate_of != null || p.requires_manual != null ? [] : [p.replaces_certificado_row, p.joins_goal_row])));
    const cuotas = loadExistingFlows([goal]).flatMap((f) => (f.units == null || superseded.has(f.movementId) ? [] : [{ day: f.ymd, units: Math.sign(f.signedClp) * Math.abs(f.units) }]));
    const sales: { day: string; units: number; messageId: string }[] = [];
    for (const p of planned) {
      const units = writtenCuotas(p, goal);
      if (units == null) continue;
      if (units < 0) sales.push({ day: p.occurred_on, units, messageId: p.source.message_id });
      else cuotas.push({ day: p.occurred_on, units });
    }
    const heldOn = (day: string) => cuotas.reduce((sum, c) => (c.day <= day ? sum + c.units : sum), 0);
    for (const sale of sales.sort((a, b) => a.day.localeCompare(b.day))) {
      const days = [sale.day, ...cuotas.flatMap((c) => (c.day > sale.day ? [c.day] : []))];
      if (days.some((day) => Math.round((heldOn(day) + sale.units) * 1e4) < 0)) refused.add(sale.messageId);
      else cuotas.push(sale);
    }
  }
  if (refused.size === 0) return [...planned];
  return planned.map((p) => (refused.has(p.source.message_id) && p.duplicate_of == null && p.requires_manual == null ? { ...p, requires_manual: GOAL_OVERDRAWN } : p));
}
