/**
 * `bank-balance:<account>:<currency>` (docs/card-triage-plan.md §3): the balance a bank states at
 * login against the account's ledger in its own currency (`bankAccountBalances.ts`). Tier
 * `synthetic`: the coded rule, then a reproduction planted on the synthetic person and the model.
 *
 * - The slice: the account's last 20 balance snapshots with their stored checks (no account number:
 *   it is personal and the check does not read it), and its movements from `windowDays` before the
 *   last agreeing snapshot through the newest one's Chile day.
 * - Explanation classes (`explain.ts`): `read_day` — the movements dated the newest read's own day
 *   sum to the difference (the ledger counts a row of that day the bank posted after the login);
 *   `ledger_movement` — one movement's effect equals it (booked twice, or one the bank does not
 *   have); `none`.
 * - The rule: `read_day` is transient — the next login, a day later at most, should agree;
 *   `expect_by` = the read's day + 2, never before tomorrow. Everything else goes to the
 *   reproduction. No rule writes: a fix needs the movement's owner to say which side is right.
 * - The reproduction: a new account in the real one's asset group (its cash currency declared when
 *   foreign), a counterpart account for the other legs, every movement drawn in the currency's coin
 *   with its legs, kind and sign kept, the movements explaining the difference drawn first and the
 *   difference set from what they planted; each snapshot written at the shifted instant and judged by
 *   the check itself (`judgeLatestBankAccountBalances`), oldest first.
 */
import { ruleDecides, type RulesFinding } from "../investigate/rulesDraft.js";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { judgeLatestBankAccountBalances, ledgerBalanceInOwnCurrency } from "../../bankAccountBalances.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { stream } from "../../demoData/rng.js";
import { currencyMinorDigits, isHomeCurrency, roundToCurrency } from "../../displayUnits.js";
import { insertMovement } from "../../movementWrites.js";
import { signedClpDeltaForAccountMovement, signedNativeDeltaForAccountMovement } from "../../movementTransfer.js";
import { explainSlice } from "../investigate/explain.js";
import { ROW_SQL, chileDay, roleOf, sliceAccount, type BankBalanceSlice, type Row, type SliceAccountRole, type SliceRead } from "../investigate/slice.js";
import { SYNTH, drawInCoin, plantAccount, shiftInstant, sliceNumbers, type Synthesis } from "../investigate/synthesize.js";
import type { JudgeReading, RulesContext, TriageFamilyModule } from "./types.js";
import { APP_EVIDENCE } from "../../flows/movementEvidence.js";

const PREFIX = "bank-balance:";

/** The key of the check's condition (`bankDifferenceConditionKey` in `bankDifferenceNotices.ts`, rebuilt here to stay free of it). */
function bankBalanceKey(accountId: number, currency: string): string {
  return `${PREFIX}${accountId}:${currency}`;
}

/** One row's effect on the account's ledger in `currency`, read the way `ledgerBalanceInOwnCurrency` reads it. */
function effectOn(row: Row, account: number, currency: string): number {
  return isHomeCurrency(currency) ? signedClpDeltaForAccountMovement(row, account) : signedNativeDeltaForAccountMovement(row, account, currency);
}

function parseKey(key: string): { account: number; currency: string } {
  const [, accountText, currency] = key.split(":");
  const account = Number(accountText);
  if (!key.startsWith(PREFIX) || !Number.isInteger(account) || account <= 0 || !currency) throw new Error(`slice: ${key} is not a bank-balance key`);
  return { account, currency };
}

type SnapshotRow = { id: number; issuer: string; observed_at: string; balance: number; status: "ok" | "mismatch" | null; ledger_balance: number | null; diff: number | null };

const SNAPSHOTS_SQL = `SELECT s.id, s.issuer, s.observed_at, s.balance, c.status, c.ledger_balance, c.diff
  FROM bank_account_balance_snapshots s LEFT JOIN bank_account_balance_checks c ON c.snapshot_id = s.id
  WHERE s.account_id = ? AND s.currency = ?`;

/** The check's reading: the account's ledger on the newest snapshot's Chile day against the balance the bank stated. */
function judgeBankBalance(key: string): JudgeReading {
  const { account, currency } = parseKey(key);
  const newest = db.prepare(`${SNAPSHOTS_SQL} ORDER BY s.observed_at DESC, s.id DESC LIMIT 1`).get(account, currency) as SnapshotRow | undefined;
  if (!newest) throw new Error(`judge: no bank balance snapshot for ${key}`);
  const diff = roundToCurrency(ledgerBalanceInOwnCurrency(account, currency, chileDay(newest.observed_at)) - newest.balance, currency);
  return { diff, within_tolerance: diff === 0, read_id: newest.id };
}

function bankBalanceSlice(key: string, windowDays: number): BankBalanceSlice {
  const { account, currency } = parseKey(key);
  const rows = (db.prepare(`${SNAPSHOTS_SQL} ORDER BY s.observed_at DESC, s.id DESC LIMIT 20`).all(account, currency) as SnapshotRow[]).reverse();
  const newest = rows.at(-1);
  if (!newest) throw new Error(`slice: no bank balance snapshot for ${key}`);
  let streak = 0;
  const reads: SliceRead[] = rows.map((r) => {
    if (r.status == null || r.ledger_balance == null || r.diff == null) throw new Error(`slice: bank balance snapshot ${r.id} was never judged`);
    streak = r.status === "mismatch" ? streak + 1 : 0;
    return { id: r.id, read_at: r.observed_at, day: chileDay(r.observed_at), stated: r.balance, app: r.ledger_balance, diff: r.diff, status: r.status, streak, list_compared_at: null };
  });
  const lastOk = db.prepare(`${SNAPSHOTS_SQL} AND c.status = 'ok' ORDER BY s.observed_at DESC, s.id DESC LIMIT 1`).get(account, currency) as SnapshotRow | undefined;
  const firstRead = reads[0];
  if (!firstRead) throw new Error(`slice: no bank balance snapshot for ${key}`);
  const since = addDaysIso(lastOk == null ? firstRead.day : chileDay(lastOk.observed_at), -windowDays);
  const readDay = chileDay(newest.observed_at);
  const legs = `(account_id = ? OR from_account_id = ? OR to_account_id = ?)`;
  const inWindow = db.prepare(`${ROW_SQL} WHERE ${legs} AND occurred_on >= ? AND occurred_on <= ? ORDER BY occurred_on, id`).all(account, account, account, since, readDay) as Row[];
  const before = db.prepare(`${ROW_SQL} WHERE ${legs} AND occurred_on < ?`).all(account, account, account, since) as Row[];
  const roles = new Map<number, SliceAccountRole>([[account, "bank_cash"]]);
  for (const r of inWindow) {
    for (const end of [r.from_account_id, r.to_account_id]) if (end != null && !roles.has(end)) roles.set(end, "other_cash");
  }
  const round = (n: number) => roundToCurrency(n, currency) || 0;
  const judge = judgeBankBalance(key);
  return {
    family: PREFIX,
    key,
    issuer: newest.issuer,
    account,
    currency,
    window_days: windowDays,
    since,
    accounts: [...roles].map(([id, role]) => sliceAccount(id, role)),
    opening_cash: round(before.reduce((s, r) => s + effectOn(r, account, currency), 0)),
    movements: inWindow.map((r) => ({
      id: r.id,
      occurred_on: r.occurred_on,
      flow_kind: r.flow_kind,
      effect: round(effectOn(r, account, currency)),
      amount: r.amount,
      currency: r.currency,
      counter_amount: r.counter_amount,
      counter_currency: r.counter_currency,
      units_delta: r.units_delta,
      from_role: roleOf(r.from_account_id, roles),
      to_role: roleOf(r.to_account_id, roles),
      account_role: roleOf(r.account_id, roles),
      note: r.note,
      held_before: null,
    })),
    reads,
    last_ok_read_at: lastOk?.observed_at ?? null,
    list_problems: [],
    diff: judge.diff,
    within_tolerance: judge.within_tolerance,
    tolerance: 10 ** -currencyMinorDigits(currency) / 2,
  };
}

/** `read_day`: transient, the next login should agree. Anything else is not the rule's to decide. */
function bankBalanceRules(slice: BankBalanceSlice, ctx: RulesContext): RulesFinding | null {
  const explanation = explainSlice(slice);
  const newest = slice.reads.at(-1);
  if (explanation.class !== "read_day" || newest == null || slice.within_tolerance) return null;
  const tomorrow = addDaysIso(chileWallClockAt(ctx.now).ymd, 1);
  const expectBy = [addDaysIso(newest.day, 2), tomorrow].sort().at(-1) ?? tomorrow;
  return ruleDecides({
    verdict: "transient",
    confidence: "medium",
    summary:
      "The ledger counts movements dated the day of the bank's reading that the bank had not posted yet at that login; together they are the whole difference. The next reading should agree.",
    evidence: [
      ...explanation.matching_movements.map((m) => ({ kind: "row" as const, ref: `movements:${m.id}`, note: "Dated the reading's own day." })),
      { kind: "read", ref: `bank_account_balance_snapshots:${newest.id}`, note: `status ${newest.status}, streak ${newest.streak}` },
    ],
    expect_by: expectBy,
  });
}

/** Plants the slice's shape in the open (synthetic) database, judged by the check itself. */
function synthesizeBankBalance(real: BankBalanceSlice, seed: number): Synthesis {
  return db.transaction(() => {
    const rng = stream(seed, `triage|${real.key}`);
    const avoid = sliceNumbers(real);
    const shift = -7 * rng.int(8, 40);
    const day = (ymd: string) => addDaysIso(ymd, shift);
    const digits = currencyMinorDigits(real.currency);
    const draw = (x: number) => drawInCoin(rng, x, avoid, digits);
    const own = real.accounts.find((a) => a.role === "bank_cash");
    if (own == null) throw new Error("synthesize: the slice has no bank account");
    const account = plantAccount(own.group_slug, `${real.issuer} ${real.currency} account`, null);
    if (!isHomeCurrency(real.currency)) db.prepare(`UPDATE accounts SET cash_currency = ? WHERE id = ?`).run(real.currency, account);
    const planted = [account];
    let other: number | null = null;
    const accountFor = (role: SliceAccountRole | null): number | null => {
      if (role == null) return null;
      if (role === "bank_cash") return account;
      if (other == null) {
        const counterpart = real.accounts.find((a) => a.role === "other_cash");
        other = plantAccount(counterpart?.group_slug ?? own.group_slug, "counterpart", null);
        if (!isHomeCurrency(real.currency) && counterpart == null) db.prepare(`UPDATE accounts SET cash_currency = ? WHERE id = ?`).run(real.currency, other);
        planted.push(other);
      }
      return other;
    };
    const note = `${SYNTH} movement`;
    // The window opens with a balance like the real one, so the ledger is never negative where it was not.
    if (real.opening_cash !== 0) {
      insertMovement({ accountId: account, amount: Math.abs(draw(real.opening_cash)), currency: real.currency, occurredOn: addDaysIso(day(real.since), -1), flowKind: "deposit", note, evidence: APP_EVIDENCE });
    }
    const plantedEffects: number[] = [];
    for (const m of real.movements) {
      const amount = Math.abs(draw(m.amount)) * Math.sign(m.amount);
      const counter = m.counter_amount == null || m.counter_currency == null ? null : Math.abs(drawInCoin(rng, m.counter_amount, avoid, currencyMinorDigits(m.counter_currency)));
      const from = accountFor(m.from_role);
      const to = accountFor(m.to_role);
      const id =
        from != null && to != null
          ? insertMovement({
              fromAccountId: from,
              toAccountId: to,
              amount: Math.abs(amount),
              currency: m.currency,
              ...(counter == null || m.counter_currency == null ? {} : { counterAmount: counter, counterCurrency: m.counter_currency }),
              occurredOn: day(m.occurred_on),
              flowKind: m.flow_kind,
              note,
              evidence: APP_EVIDENCE,
            })
          : insertMovement({ accountId: accountFor(m.account_role) ?? account, amount, currency: m.currency, occurredOn: day(m.occurred_on), flowKind: m.flow_kind, note, evidence: APP_EVIDENCE });
      const row = db.prepare(`${ROW_SQL} WHERE id = ?`).get(id) as Row;
      plantedEffects.push(roundToCurrency(effectOn(row, account, real.currency), real.currency));
    }
    // The newest read's difference comes from what explains the real one, so the class holds.
    const explanation = explainSlice(real);
    const explaining = explanation.matching_movements.map((m) => plantedEffects[real.movements.indexOf(m)] ?? 0);
    const newestDiff =
      explanation.class === "read_day"
        ? roundToCurrency(explaining.reduce((s, e) => s + e, 0), real.currency)
        : explanation.class === "ledger_movement"
          ? (explaining[0] ?? draw(real.diff))
          : draw(real.diff);
    const newest = real.reads.at(-1);
    // Equal real differences stay equal: an earlier read showing the newest's difference shows the newest's synthetic one.
    const drawn = new Map<number, number>(newest == null ? [] : [[newest.diff, newestDiff]]);
    for (const r of real.reads) {
      const diff = r.status === "ok" ? 0 : (drawn.get(r.diff) ?? draw(r.diff));
      drawn.set(r.diff, diff);
      const observedAt = shiftInstant(r.read_at, shift);
      const ledger = ledgerBalanceInOwnCurrency(account, real.currency, chileDay(observedAt));
      db.prepare(
        `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
         VALUES (?, ?, ?, 'checking', ?, ?, ?, 'active', ?, ?)`
      ).run(`triage-synthetic-${seed}-${r.id}`, real.issuer, `000${account}${rng.int(1000, 9999)}`, real.currency, roundToCurrency(ledger - diff, real.currency), `${SYNTH} account`, observedAt, account);
      judgeLatestBankAccountBalances();
    }
    return { key: bankBalanceKey(account, real.currency), seed, shift_days: shift, accounts: planted };
  })();
}

export const bankBalanceFamily = {
  cutSlice: bankBalanceSlice,
  explain: bankBalanceRules,
  missingEvidence: "Deciding it needs a reproduction the model can read, or the owner saying which side has the movement right.",
  synthesize: synthesizeBankBalance,
} satisfies TriageFamilyModule<BankBalanceSlice>;
