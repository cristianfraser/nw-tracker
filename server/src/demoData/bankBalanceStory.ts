/**
 * The demo's bank-balance difference (docs/demo-triage-plan.md, S3): the one open condition the
 * coded rules leave to the model. From {@link BankBalanceStory.night} on, the bank states the peso
 * checking account's balance without one debit the ledger holds from the weeks before, as if it had
 * reversed it; every later night carries the same gap, so the condition stays open with one
 * difference. The ledger is untouched (no invariant or tax pass moves): only the stated balance is.
 *
 * The slice is the same shape whatever day the demo is built, so a recorded model answer about it
 * stays true (`demoData/triage/`): the night, the first of three to twenty back that fits, is one with
 * no ledger movement on the account (the gap opens with nothing booked that day), the night before
 * it is read and agrees, and the debit is a single-leg one with no flow kind (as the recorded answer
 * says) of two to eighteen days before (inside the slice's twenty reads, with an agreeing read on or
 * after its day). The finding is stored by the first morning's pick, whose slice ends at the night's
 * read: one read that differs, nothing booked since the last that agrees. The rule does not decide it: the debit is dated
 * before the night, so the read's own day does not explain it (`read_day`); one movement equals it
 * (`ledger_movement`), which needs the owner to say which side is right.
 */
import { chileCalendarAddDays } from "../chileDate.js";
import { db } from "../db.js";
import { signedClpDeltaForAccountMovement } from "../movementTransfer.js";
import { ROW_SQL, type Row } from "../conditionTriage/investigate/slice.js";
import type { Ymd } from "./person.js";
import type { Rng } from "./rng.js";

export type BankBalanceStory = {
  account_id: number;
  /** The first night the bank's stated balance leaves the debit out. */
  night: Ymd;
  /** The debit the bank leaves out, and what that adds to the stated balance. */
  dropped: { movement_id: number; occurred_on: Ymd; offset: number };
};

/** The bank's peso checking account the story is told on (the one Santander peso account declared). */
function storyAccount(): number {
  const rows = db.prepare(`SELECT account_id FROM bank_account_numbers WHERE issuer = 'santander' AND currency = 'clp'`).all() as { account_id: number }[]; // convention-ok: the demo replays Santander's peso product
  const only = rows.length === 1 ? rows[0] : undefined;
  if (only == null) throw new Error(`demo bank balance story: ${rows.length} Santander peso accounts declared, expected one`);
  return only.account_id;
}

function movementsOn(accountId: number, ymd: Ymd): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE occurred_on = ? AND (account_id = ? OR from_account_id = ? OR to_account_id = ?)`).get(ymd, accountId, accountId, accountId) as {
      n: number;
    }
  ).n;
}

/** Plans the story over the ledger as written (the ingest history is the generator's last step). */
export function planBankBalanceStory(today: Ymd, r: Rng): BankBalanceStory {
  const accountId = storyAccount();
  // The first quiet night 3 to 20 back (the account is quiet for weeks at a time) with a single-leg debit 2 to 18 days before it: the debit's
  // read stays inside the slice's 20 reads, and the recorded answer holds whichever it is.
  for (let back = 3; back <= 20; back++) {
    const night = chileCalendarAddDays(today, -back);
    if (movementsOn(accountId, night) > 0) continue;
    const debits = (
      db
        .prepare(`${ROW_SQL} WHERE account_id = ? AND from_account_id IS NULL AND to_account_id IS NULL AND flow_kind IS NULL AND occurred_on BETWEEN ? AND ? ORDER BY occurred_on, id`)
        .all(accountId, chileCalendarAddDays(night, -18), chileCalendarAddDays(night, -2)) as Row[]
    ).filter((row) => signedClpDeltaForAccountMovement(row, accountId) < 0);
    const pick = debits.length === 0 ? undefined : debits[r.int(0, debits.length - 1)];
    if (pick == null) continue;
    return {
      account_id: accountId,
      night,
      dropped: { movement_id: pick.id, occurred_on: pick.occurred_on, offset: -signedClpDeltaForAccountMovement(pick, accountId) },
    };
  }
  throw new Error(`demo bank balance story: no quiet night 3 to 20 before ${today} on account ${accountId} with a single-leg debit 2 to 18 days before it`);
}

/** The nights whose bank checks always run: the night before the story's (it agrees) and the story's own (it differs first). */
export function bankBalanceStoryReadNights(story: BankBalanceStory): Ymd[] {
  return [chileCalendarAddDays(story.night, -1), story.night];
}

/** What the bank adds to the ledger's balance of `accountId` on night `ymd`. */
export function bankBalanceOffset(story: BankBalanceStory, accountId: number, ymd: Ymd): number {
  return accountId === story.account_id && ymd >= story.night ? story.dropped.offset : 0;
}
