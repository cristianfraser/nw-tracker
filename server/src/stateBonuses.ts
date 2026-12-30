/**
 * The State's bonus of an APV régimen A (15 % of the year's deposits, at most 6 UTM a year; art. 20 O DL 3.500), paid by the
 * State into the goal. A mail that names it books it as such, and so does a certificado whose medio does. Some certificados
 * print it as an ordinary transfer, and some mails say only that a deposit was invested: nothing then tells it from the
 * person's own money, so the app never decides. It asks once about a deposit that may be one ({@link whyNotStateBonus}) and
 * the row stands as the person's own until they answer; they may also mark or unmark any deposit on the account's page.
 *
 * What makes a deposit a candidate is no proof: money another person paid in, or that left a bank the app does not know,
 * looks the same.
 *
 * An answer names the deposit by its pesos, day and cuotas (`state_bonus_answers`), and {@link settleStateBonuses} gives the row
 * its kind after every document: the certificado's row gives way to its mail's, and accounts are joined. The person's word
 * stands over any document's; one that names as the bonus what they called their own is asked about again, once.
 */
import type { ApvDeposit, ApvDepositsResponse, StateBonusQuestionDto } from "nw-tracker-contracts/dto/stateBonus";
import type { AppMessagesAttentionResponse } from "nw-tracker-contracts/dto";
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { bankDocumentsCover, bankDocumentsTouch } from "./bankDataCoverage.js";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { acknowledgedConditionKeys } from "./conditionFacts.js";
import { db } from "./db.js";
import { DEPOSIT_FLOW_KIND_STATE } from "./depositFlowKind.js";
import { fromMinorIn, HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { InputError } from "./inputError.js";
import { pairOneToOne } from "./matching/pairing.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { movementWrite, restateMovementKind } from "./movementWrites.js";

const APV_A_SLUG = "retirement_apv_a";
/** The most the State pays a year, in UTM, and the share of the deposits it adds. */
const YEARLY_CAP_UTM = 6;
const BONUS_SHARE = 0.15;
/** The cap is counted in another month's UTM than the one it is paid in. */
const CAP_SLACK = 1.05;
/** How long before its investment a deposit may have left the bank: Fintual keeps pesos nobody invests up to 10 days. */
const LEFT_BANK_WITHIN_DAYS = 10;
/** An account no document of which came within this many days had closed, or was not open. */
const ACCOUNT_IN_USE_DAYS = 62;
/**
 * The State deposits the bonus yearly (art. 20 O DL 3.500): with this many more deposits within half a year that may each be it,
 * somebody pays into the goal regularly. A guess, which only leaves a question out: the account's page still marks any deposit.
 */
const HABIT_OTHERS = 3;
const HABIT_DAYS = 182;
/** Cuotas are printed to four decimals. */
const UNITS_TOLERANCE = 0.0001;

export const STATE_BONUS_KEY_PREFIX = "state-bonus:";

type Deposit = {
  id: number;
  account_id: number;
  account_key: string;
  account_name: string;
  occurred_on: string;
  amount_minor: number;
  units: number | null;
  flow_kind: string | null;
  /** On the goal alone: no account on file paid it. */
  alone: 0 | 1;
};

type Answer = { id: number; account_key: string; occurred_on: string; amount_minor: number; units: number | null; is_bonus: 0 | 1; contradicted: "asks" | "answered" | null };

/** Every deposit of an APV régimen A, oldest first; one from another account of the same régimen is no new money. */
function depositsOnFile(): Deposit[] {
  return db
    .prepare(
      `WITH apv AS (
         SELECT a.id, COALESCE(a.import_key, '') AS account_key, a.name FROM accounts a
         JOIN asset_groups g ON g.id = a.asset_group_id LEFT JOIN asset_groups p ON p.id = g.parent_id
         WHERE '${APV_A_SLUG}' IN (g.slug, p.slug))
       SELECT m.id, apv.id AS account_id, apv.account_key, apv.name AS account_name, m.occurred_on, m.amount_minor, ABS(m.units_delta) AS units, m.flow_kind,
              m.account_id IS NOT NULL AS alone
       FROM movements m JOIN apv ON apv.id = COALESCE(m.account_id, m.to_account_id)
       WHERE m.currency = '${HOME_CURRENCY}' AND m.amount_minor > 0 AND COALESCE(m.flow_kind, '${DEPOSIT_FLOW_KIND_STATE}') = '${DEPOSIT_FLOW_KIND_STATE}'
         AND (m.from_account_id IS NULL OR m.from_account_id NOT IN (SELECT id FROM apv))
       ORDER BY m.occurred_on, m.id`
    )
    .all() as Deposit[];
}

const answersOnFile = (): Answer[] => db.prepare(`SELECT id, account_key, occurred_on, amount_minor, units, is_bonus, contradicted FROM state_bonus_answers ORDER BY id`).all() as Answer[];

/** Which deposit each answer is about: the same pesos and cuotas within days, one to one. One paid from an account is no longer the deposit it was. */
function answersByDeposit(deposits: readonly Deposit[]): Map<number, Answer> {
  const { pairs } = pairOneToOne(answersOnFile(), deposits.filter((d) => d.alone === 1), {
    strategy: "nearest_global",
    accepts: (a, d) =>
      a.amount_minor === d.amount_minor &&
      (a.units == null || d.units == null || Math.abs(a.units - d.units) < UNITS_TOLERANCE) &&
      Math.abs(daysBetweenIso(a.occurred_on, d.occurred_on)) <= BROKER_SETTLEMENT_WINDOW_DAYS,
    distance: (a, d) => Math.abs(daysBetweenIso(a.occurred_on, d.occurred_on)) + (a.account_key === d.account_key ? 0 : 0.5),
  });
  return new Map(pairs.map((p) => [p.right.id, p.left]));
}

export type NotAStateBonus =
  /** Paid from an account on file, linked to a bank line or named by a tax settlement. */
  | "explained"
  /** Above the State's yearly most, or above 15 % of all that was deposited before. */
  | "too_large"
  | "no_utm"
  /** Some account's documents do not say what left it in those days. */
  | "bank_not_covered"
  /** Pesos of this size left an account in those days, or a payslip took them. */
  | "may_be_own"
  /** One of the deposits an employer or a bank the app does not know pays through the year. */
  | "regular";

/**
 * Why a deposit nobody has said anything of is not asked about; null when it is. It is asked when it is on the goal alone,
 * the person's peso accounts are documented whole over the days it could have left them and none lists its pesos, nor
 * does a payslip, it is no larger than a bonus can be, and it is not one of many alike.
 */
export function whyNotStateBonus(d: Deposit, deposits: readonly Deposit[]): NotAStateBonus | null {
  const why = whyNoBonusByItself(d, deposits);
  if (why != null) return why;
  const alike = deposits.filter((o) => o.id !== d.id && o.account_id === d.account_id && o.flow_kind == null && Math.abs(daysBetweenIso(o.occurred_on, d.occurred_on)) <= HABIT_DAYS && whyNoBonusByItself(o, deposits) == null);
  return alike.length >= HABIT_OTHERS ? "regular" : null;
}

function whyNoBonusByItself(d: Deposit, deposits: readonly Deposit[]): Exclude<NotAStateBonus, "regular"> | null {
  const flow = { id: d.id };
  if (
    d.alone === 0 ||
    db.prepare(`SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.counterpart_flow_id WHERE l.kind = 'funded_deposit' AND m.id = @id`).get(flow) !== undefined ||
    db.prepare(`SELECT 1 FROM f22_settlements WHERE movement_id = @id`).get(flow) !== undefined
  ) {
    return "explained";
  }
  const utm = (db.prepare(`SELECT utm_clp FROM utm_daily WHERE substr(date, 1, 7) = ?`).get(d.occurred_on.slice(0, 7)) as { utm_clp: number } | undefined)?.utm_clp;
  if (utm === undefined) return "no_utm";
  const before = deposits.reduce((sum, o) => (o.occurred_on < d.occurred_on && o.flow_kind == null ? sum + o.amount_minor : sum), 0);
  if (d.amount_minor > Math.min(toMinorIn(Math.round(YEARLY_CAP_UTM * utm), HOME_CURRENCY), BONUS_SHARE * before) * CAP_SLACK) return "too_large";
  const from = addDaysIso(d.occurred_on, -LEFT_BANK_WITHIN_DAYS);
  const to = addDaysIso(d.occurred_on, BROKER_SETTLEMENT_WINDOW_DAYS);
  const inUse = listMovementBalanceCashAccountIds().filter((id) => bankDocumentsTouch(id, addDaysIso(from, -ACCOUNT_IN_USE_DAYS), to));
  if (inUse.length === 0 || !inUse.every((id) => bankDocumentsCover(id, from, to))) return "bank_not_covered";
  // Any account on file: the bank's, or another fund the pesos moved from. A transfer into the goal itself is another deposit.
  const left = db.prepare(
    `SELECT 1 FROM movements m WHERE m.currency = '${HOME_CURRENCY}' AND m.occurred_on BETWEEN ? AND ?
       AND ((m.account_id IS NOT NULL AND m.amount_minor = ?) OR (m.from_account_id IS NOT NULL AND m.amount_minor = ? AND m.to_account_id IS NOT ?))`
  );
  if (left.get(from, to, -d.amount_minor, d.amount_minor, d.account_id) !== undefined) return "may_be_own";
  const onPayslip = db.prepare(
    `SELECT 1 FROM payslip_lines l JOIN payroll_work_earnings p ON p.id = l.payslip_id
     WHERE l.kind = 'voluntary_pension' AND l.amount_minor = ? AND p.period_month BETWEEN ? AND ?`
  );
  if (onPayslip.get(d.amount_minor, addDaysIso(d.occurred_on, -ACCOUNT_IN_USE_DAYS).slice(0, 7), d.occurred_on.slice(0, 7)) !== undefined) return "may_be_own";
  return null;
}

type Asked = { deposit: Deposit; contradicted: boolean };

function askedDeposits(): Asked[] {
  const deposits = depositsOnFile();
  const answers = answersByDeposit(deposits);
  return deposits.flatMap((deposit): Asked[] => {
    const answer = answers.get(deposit.id);
    if (answer != null) return answer.contradicted === "asks" ? [{ deposit, contradicted: true }] : [];
    return deposit.flow_kind == null && whyNotStateBonus(deposit, deposits) == null ? [{ deposit, contradicted: false }] : [];
  });
}

/**
 * Gives every answered deposit the kind its answer says, then opens and ends the questions. Call it at the end of whatever
 * books a goal's deposits or a peso account's lines; it writes only what changed.
 */
export function settleStateBonuses(): void {
  movementWrite(() =>
    db.transaction(() => {
      const deposits = depositsOnFile();
      const contradicts = db.prepare(`UPDATE state_bonus_answers SET contradicted = 'asks' WHERE id = ? AND contradicted IS NULL`);
      for (const [id, answer] of answersByDeposit(deposits)) {
        const now = deposits.find((d) => d.id === id)?.flow_kind ?? null;
        const said = answer.is_bonus === 1 ? DEPOSIT_FLOW_KIND_STATE : null;
        if (now === said) continue;
        // Only a document writes the kind over the person's «no».
        if (said == null) contradicts.run(answer.id);
        restateMovementKind(id, said);
      }
      const asked = askedDeposits();
      const open = new Set(asked.map((a) => `${STATE_BONUS_KEY_PREFIX}${a.deposit.id}`));
      for (const key of new Set([...openAppMessageKeys(STATE_BONUS_KEY_PREFIX), ...acknowledgedConditionKeys(STATE_BONUS_KEY_PREFIX)])) if (!open.has(key)) resolveAppMessages(key);
      for (const { deposit: d, contradicted } of asked) {
        const what = `${d.account_name}, ${d.occurred_on}: ${fromMinorIn(d.amount_minor, HOME_CURRENCY)} ${HOME_CURRENCY.toUpperCase()}`;
        raiseConditionOnce(
          `${STATE_BONUS_KEY_PREFIX}${d.id}`,
          contradicted ? "A document names as the State's bonus a deposit you called your own" : "A deposit of your APV may be the State's bonus",
          contradicted
            ? `${what}. It stays your own money until you say otherwise.`
            : `${what}. No account on file lists this money leaving, and it is no larger than the bonus can be. Until you answer it counts as your own deposit.`,
          { facts: [contradicted ? "a document names it as the bonus" : `deposit of ${d.occurred_on}`] }
        );
      }
    })()
  );
}

const asQuestion = ({ deposit: d, contradicted }: Asked): StateBonusQuestionDto => ({
  movement_id: d.id,
  account_id: d.account_id,
  account_name: d.account_name,
  occurred_on: d.occurred_on,
  amount: fromMinorIn(d.amount_minor, HOME_CURRENCY),
  currency: HOME_CURRENCY,
  contradicted,
});

/** Adds the deposit to each condition, open or closed by hand, that asks whether it is the State's bonus. */
export function withStateBonusQuestions(body: AppMessagesAttentionResponse): AppMessagesAttentionResponse {
  const asks = (key: string | null): boolean => key?.startsWith(STATE_BONUS_KEY_PREFIX) === true;
  if (!body.open.some((e) => asks(e.message.condition_key)) && !body.acknowledged.some((e) => asks(e.condition_key))) return body;
  const questions = new Map(askedDeposits().map((a) => [`${STATE_BONUS_KEY_PREFIX}${a.deposit.id}`, asQuestion(a)]));
  const with_ = <T extends object>(entry: T, key: string | null): T => {
    const question = key == null ? undefined : questions.get(key);
    return question == null ? entry : { ...entry, state_bonus_question: question };
  };
  return { ...body, open: body.open.map((e) => with_(e, e.message.condition_key)), acknowledged: body.acknowledged.map((e) => with_(e, e.condition_key)) };
}

/** Whether the account is an APV régimen A: its page lists its deposits to mark. */
export function isApvRegimeA(accountId: number): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id LEFT JOIN asset_groups p ON p.id = g.parent_id WHERE a.id = ? AND '${APV_A_SLUG}' IN (g.slug, p.slug)`)
      .get(accountId) !== undefined
  );
}

export function apvDepositsResponse(accountId: number): ApvDepositsResponse {
  if (!isApvRegimeA(accountId)) return { deposits: [] };
  const deposits = depositsOnFile();
  const answers = answersByDeposit(deposits);
  const asked = new Set(askedDeposits().map((a) => a.deposit.id));
  const rows = deposits.filter((d) => d.account_id === accountId).map((d): ApvDeposit => {
    const is_bonus = d.flow_kind != null;
    return {
      movement_id: d.id,
      occurred_on: d.occurred_on,
      amount: fromMinorIn(d.amount_minor, HOME_CURRENCY),
      currency: HOME_CURRENCY,
      is_bonus,
      said_by: answers.has(d.id) ? "person" : is_bonus ? "document" : null,
      asked: asked.has(d.id),
      paid_from_account: d.alone === 0,
    };
  });
  return { deposits: rows.reverse() };
}

/** Keeps what the person says of a deposit and books it; a new answer replaces the last. */
export function answerStateBonus(accountId: number, movementId: number, isBonus: boolean): ApvDepositsResponse {
  db.transaction(() => {
    const deposits = depositsOnFile();
    const deposit = deposits.find((d) => d.id === movementId && d.account_id === accountId);
    if (deposit == null) throw new InputError(`movement ${movementId} is no deposit of an APV régimen A on account ${accountId}`, 404);
    if (isBonus && deposit.alone === 0) throw new InputError(`movement ${movementId} was paid from an account on file, so it is no bonus: undo that pair in /panel/mirror-pairs first`, 409);
    const linked = db.prepare(`SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.counterpart_flow_id WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND m.id = ?`);
    if (isBonus && linked.get(movementId) !== undefined) throw new InputError(`movement ${movementId} is linked by hand to the bank debit that paid it, so it is no bonus: remove that link first`, 409);
    if (deposit.alone === 0) return;
    const before = answersByDeposit(deposits).get(movementId);
    // They have seen that a document names it: the same document says nothing new.
    const contradicted = !isBonus && (before?.contradicted != null || (before == null && deposit.flow_kind != null)) ? "answered" : null;
    if (before != null) db.prepare(`DELETE FROM state_bonus_answers WHERE id = ?`).run(before.id);
    db.prepare(`INSERT INTO state_bonus_answers (account_key, occurred_on, amount_minor, units, is_bonus, contradicted) VALUES (?, ?, ?, ?, ?, ?)`).run(
      deposit.account_key,
      deposit.occurred_on,
      deposit.amount_minor,
      deposit.units,
      isBonus ? 1 : 0,
      contradicted
    );
    // Before settling, which reads a kind that is not the answer's as a document's word.
    const kind = isBonus ? DEPOSIT_FLOW_KIND_STATE : null;
    if (deposit.flow_kind !== kind) movementWrite(() => restateMovementKind(movementId, kind));
    settleStateBonuses();
  })();
  return apvDepositsResponse(accountId);
}
