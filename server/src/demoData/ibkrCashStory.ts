/**
 * The demo's IBKR cash story (docs/demo-triage-plan.md, S1 and S5): the triage's fixes on a broker
 * the demo holds, and the ladder they climb.
 *
 * **S5, the ladder.** The story's last month-end interest credits on IBKR USD each go missing from
 * the ledger for a few days, as a feed that missed them would leave it: the row is taken out the
 * night after its day, IBKR's cash states it two nights running (the condition raised on the second,
 * its list compared), the next morning's pick stores the coded `broker.listed_missing` fix, and that
 * night's read agrees once the fix booked the row again, so the ledger ends with the story's
 * amounts. The first {@link FIXES_TO_EARN_AUTO} fixes are applied by the user mid-morning
 * (`applyFindingByUser`) and confirmed by the agreeing read; the next noon the user switches the
 * kind to automatic with the amount cap the switch proposes (`setFixPatternMode`); the newest
 * credit's fix is applied by the pick itself (`maybeAutoApply` in `writeTriagePick`) and confirmed
 * the same way.
 *
 * **S1, the open fix.** Four nights back IBKR agrees with the ledger; three nights back it states a
 * credit-interest adjustment the ledger lacks (not in the story, larger than the cap); two nights
 * back the same difference stands a second read, which raises the condition, and the list is
 * compared. The last morning's pick stores the proved fix and, over the amount cap, leaves it to the
 * user, so the condition stays open with its fix waiting.
 *
 * IBKR has no feeder in the app, so its reads and list compares are written here, through the real
 * writers: `applyBrokerBalances` (the check, its streak, its notification and the settling of
 * applied fixes) and `recordBrokerListCompare` (the evidence the rule reads). Rows the writers stamp
 * with the wall clock are re-dated to the instant of the step that wrote them.
 */
import type { BrokerBalancesPayload } from "nw-tracker-contracts";
import { accountOrNull, brokerCashAccountIdIn } from "../brokerAdapter.js";
import { applyBrokerBalances, brokerBalanceConditionKey, brokerCashLedgerBalance } from "../brokerBalances.js";
import { stampBrokerListCompared } from "../brokerHoldings.js";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "../chileDate.js";
import { applyFindingByUser } from "../conditionTriage/apply.js";
import { recordBrokerListCompare, type BrokerListedMovement } from "../conditionTriage/brokerListCompares.js";
import { findingById, openEpisode } from "../conditionTriage/findings.js";
import { FIXES_TO_EARN_AUTO, listFixPatterns, setFixPatternMode } from "../conditionTriage/ladder.js";
import { db } from "../db.js";
import { fromMinorIn, roundToCurrency } from "../displayUnits.js";
import { deleteMovements, movementRecordsNaming } from "../movementWrites.js";
import type { Ymd } from "./person.js";
import type { Rng } from "./rng.js";

/** Minutes after 22:00 IBKR's cash is read: once the 22:30 nightly's imports are in. */
const READ_MINUTE = 50;
/** The kind of fix the ladder climbs. */
export const IBKR_STORY_PATTERN = "broker.listed_missing" as const;

type Episode = { movementId: number; day: Ymd; amount: number; by: "user" | "auto" };

type Night = {
  /** The episode whose row goes missing before this night's read. */
  hide?: Episode;
  /** S1's credit, stated from this night on. */
  s1Credit?: boolean;
  /** The list movement compared with this night's read. */
  compare?: BrokerListedMovement;
};

type Morning = { apply?: Episode; switchToAuto?: boolean };

export type IbkrCashStory = {
  cash: number;
  key: string;
  nights: Map<Ymd, Night>;
  mornings: Map<Ymd, Morning>;
  /** The mornings whose pick the story needs (a fix to apply, by the user or by the pick). */
  picks: Set<Ymd>;
  /** Dollars IBKR holds that the ledger lacks right now. */
  outstanding: number;
  s1Credit: number;
  /** Automatic fixes already taken off `outstanding`. */
  autoSettled: Set<number>;
  r: Rng;
};

function sqliteUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function listedInterest(day: Ymd, amount: number, title: string, id: string): BrokerListedMovement {
  return {
    list_id: id,
    occurred_on: day,
    occurred_at: dateAtTimeZoneWallClock(day, 9, 0, "America/Santiago").toISOString(),
    kind: "interest",
    ticker: null,
    amount,
    currency: "usd",
    units: null,
    counter_amount: null,
    counter_currency: null,
    title,
  };
}

/**
 * The story's plan, or null when the person holds no IBKR account. Its episodes are the newest
 * {@link FIXES_TO_EARN_AUTO} + 1 interest credits on IBKR USD whose nights end before S1's agreeing
 * read; throws when the story has fewer. `r` is the story's own stream.
 */
export function planIbkrCashStory(today: Ymd, r: Rng): IbkrCashStory | null {
  const cash = accountOrNull(() => brokerCashAccountIdIn("ibkr", "usd"));
  if (cash == null) return null;
  const s1Agrees = chileCalendarAddDays(today, -4);
  const rows = db
    .prepare(
      `SELECT id, occurred_on, amount_minor FROM movements
       WHERE account_id = ? AND flow_kind = 'savings_earnings' AND currency = 'usd' AND amount_minor > 0 AND occurred_on < ?
       ORDER BY occurred_on DESC, id DESC`
    )
    .all(cash, chileCalendarAddDays(s1Agrees, -3)) as { id: number; occurred_on: Ymd; amount_minor: number }[];
  const count = FIXES_TO_EARN_AUTO + 1;
  if (rows.length < count) throw new Error(`demo IBKR story: ${count} interest credits needed on IBKR USD, the story has ${rows.length}`);
  const episodes: Episode[] = rows
    .slice(0, count)
    .reverse()
    .map((row, i) => ({ movementId: row.id, day: row.occurred_on, amount: fromMinorIn(row.amount_minor, "usd"), by: i < count - 1 ? "user" : "auto" }));

  const nights = new Map<Ymd, Night>();
  const mornings = new Map<Ymd, Morning>();
  const picks = new Set<Ymd>();
  const night = (ymd: Ymd, n: Night): void => {
    if (nights.has(ymd) && Object.keys(n).length > 0 && Object.keys(nights.get(ymd) ?? {}).length > 0) {
      throw new Error(`demo IBKR story: two events on the night of ${ymd}`);
    }
    nights.set(ymd, { ...nights.get(ymd), ...n });
  };
  for (const e of episodes) {
    night(chileCalendarAddDays(e.day, -1), {}); // agrees
    night(chileCalendarAddDays(e.day, 1), { hide: e });
    night(chileCalendarAddDays(e.day, 2), { compare: listedInterest(e.day, e.amount, "USD credit interest", `demo-ibkr-${e.day}-interest`) });
    night(chileCalendarAddDays(e.day, 3), {}); // the fix's confirming read
    picks.add(chileCalendarAddDays(e.day, 3));
    if (e.by === "user") mornings.set(chileCalendarAddDays(e.day, 3), { apply: e });
  }
  const lastByUser = episodes[count - 2];
  if (lastByUser == null) throw new Error("demo IBKR story: no fix by the user");
  const switchDay = chileCalendarAddDays(lastByUser.day, 4);
  mornings.set(switchDay, { ...mornings.get(switchDay), switchToAuto: true });

  // S1: a credit too large for the automatic cap, so the fix waits for the user.
  const s1Credit = r.int(1200, 1999) / 100;
  const s1Day = chileCalendarAddDays(today, -3);
  night(s1Agrees, {});
  night(s1Day, { s1Credit: true });
  night(chileCalendarAddDays(today, -2), { compare: listedInterest(s1Day, s1Credit, "USD credit interest adjustment", `demo-ibkr-${s1Day}-interest`) });

  return { cash, key: brokerBalanceConditionKey(cash, "usd"), nights, mornings, picks, outstanding: 0, s1Credit, autoSettled: new Set(), r };
}

/** The days the story writes something on, oldest first: the caller drives the ones before the ingest history. */
export function ibkrStoryDays(story: IbkrCashStory): Ymd[] {
  return [...new Set([...story.nights.keys(), ...story.mornings.keys()])].sort();
}

/** Re-dates what the step at `at` stamped with the wall clock: messages after `firstMessage`, and the key's own state. */
function redate(story: IbkrCashStory, at: Date, firstMessage: number): void {
  const s = sqliteUtc(at);
  db.prepare(`UPDATE app_messages SET created_at = ? WHERE id > ?`).run(s, firstMessage);
  db.prepare(`UPDATE app_messages SET resolved_at = ? WHERE condition_key = ? AND resolved_at > ?`).run(s, story.key, s);
  for (const col of ["applied_at", "confirmed_at", "unconfirmed_at", "undone_at"] as const) {
    db.prepare(`UPDATE condition_findings SET ${col} = ? WHERE condition_key = ? AND ${col} > ?`).run(s, story.key, s);
  }
  db.prepare(`UPDATE triage_fix_patterns SET promoted_at = ? WHERE pattern = ? AND promoted_at > ?`).run(s, IBKR_STORY_PATTERN, s);
}

function maxId(table: "app_messages" | "broker_balance_reads" | "broker_list_compares"): number {
  return (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get() as { id: number }).id;
}

/** IBKR's cash read after the nightly of `ymd`, when the story reads that night. */
export function writeIbkrNight(story: IbkrCashStory, ymd: Ymd): void {
  const n = story.nights.get(ymd);
  if (n == null) return;
  if (n.hide != null) {
    const naming = movementRecordsNaming(n.hide.movementId);
    if (naming.length > 0) throw new Error(`demo IBKR story: interest ${n.hide.movementId} is named by ${naming.join(", ")}`);
    deleteMovements([n.hide.movementId]);
    story.outstanding = roundToCurrency(story.outstanding + n.hide.amount, "usd");
  }
  if (n.s1Credit) story.outstanding = roundToCurrency(story.outstanding + story.s1Credit, "usd");
  const at = dateAtTimeZoneWallClock(ymd, 22, READ_MINUTE, "America/Santiago");
  const stated = roundToCurrency(brokerCashLedgerBalance(story.cash, "usd", ymd) + story.outstanding, "usd");
  const before = maxId("app_messages");
  const firstRead = maxId("broker_balance_reads");
  const payload: BrokerBalancesPayload = {
    broker: "ibkr",
    read_at: at.toISOString(),
    balances: [{ currency: "usd", cash: stated, stated: { total_cash_value: stated }, stated_at: null }],
  };
  applyBrokerBalances(payload, `demo:ibkr-cash|${ymd}`);
  if (n.compare != null) {
    const listed = n.compare;
    const firstCompare = maxId("broker_list_compares");
    recordBrokerListCompare({
      broker: "ibkr",
      readAt: at.toISOString(),
      list: { movements: [listed] },
      problems: [
        { kind: "listed_missing", movement_id: null, listed, why: `interest of ${listed.amount} USD on ${listed.occurred_on} is not in the ledger`, booked_units: null, gate: null },
      ],
      written: 0,
    });
    stampBrokerListCompared("ibkr", at.toISOString());
    db.prepare(`UPDATE broker_list_compares SET created_at = ? WHERE id > ?`).run(sqliteUtc(at), firstCompare);
  }
  db.prepare(`UPDATE broker_balance_reads SET created_at = ? WHERE id > ?`).run(sqliteUtc(at), firstRead);
  redate(story, at, before);
}

/** The open episode's newest finding on the story's key. */
function openFindingId(story: IbkrCashStory): number | null {
  const episode = openEpisode(story.key);
  if (episode == null) return null;
  const row = db
    .prepare(`SELECT id FROM condition_findings WHERE condition_key = ? AND episode_message_id = ? ORDER BY id DESC LIMIT 1`)
    .get(story.key, episode.episode_message_id) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * The user's morning on `ymd`, after the 07:40 pick: the fix applied, or the kind switched to
 * automatic; and a fix the pick applied itself taken off what the ledger lacks.
 */
export function writeIbkrMorning(story: IbkrCashStory, ymd: Ymd): void {
  settleAutoApplied(story);
  const m = story.mornings.get(ymd);
  if (m == null) return;
  if (m.apply != null) {
    const id = openFindingId(story);
    if (id == null) throw new Error(`demo IBKR story: no finding on ${story.key} the morning of ${ymd}`);
    const at = dateAtTimeZoneWallClock(ymd, story.r.int(9, 11), story.r.int(0, 59), "America/Santiago");
    const before = maxId("app_messages");
    applyFindingByUser(id, "a", false, at);
    story.outstanding = roundToCurrency(story.outstanding - m.apply.amount, "usd");
    redate(story, at, before);
  }
  if (m.switchToAuto) {
    const pattern = listFixPatterns().find((p) => p.pattern === IBKR_STORY_PATTERN);
    if (pattern?.proposed_max_amount == null) throw new Error(`demo IBKR story: ${IBKR_STORY_PATTERN} proposes no amount cap`);
    const at = dateAtTimeZoneWallClock(ymd, 12, story.r.int(0, 59), "America/Santiago");
    const before = maxId("app_messages");
    // An interest fix moves no shares; the switch takes a share cap all the same.
    setFixPatternMode(IBKR_STORY_PATTERN, { mode: "auto", max_amount: pattern.proposed_max_amount, max_shares: 1 });
    redate(story, at, before);
  }
}

function settleAutoApplied(story: IbkrCashStory): void {
  const rows = db.prepare(`SELECT id FROM condition_findings WHERE condition_key = ? AND applied_by = 'auto'`).all(story.key) as { id: number }[];
  for (const { id } of rows) {
    if (story.autoSettled.has(id)) continue;
    story.autoSettled.add(id);
    const f = findingById(id);
    const action = f.options.find((o) => o.id === f.applied_option)?.actions[0];
    const amount = action != null && action.kind === "movement_create" ? action.body.amount : null;
    if (typeof amount !== "number") throw new Error(`demo IBKR story: automatic fix ${id} books no amount`);
    story.outstanding = roundToCurrency(story.outstanding - amount, "usd");
  }
}
