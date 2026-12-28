/**
 * What a broker's mail import leaves unbooked, sorted into what it means for the step and for the
 * person (`import:fintual-emails`, `import:racional-emails`).
 *
 * Three recorded states, none of them a failure: the step passes on them, and together they are
 * the broker's ONE notice (`ingest-notice:broker-mail-review:<broker>`), with a count and a list,
 * until a run finds none:
 *  - `person`: a mail the server could not book without someone deciding (a `manual` row: a
 *    company name still looked up or already asked about (`brokerFundNames.ts` in the server), two checking lines a deposit may be, …), a mail whose template is known and
 *    whose body states no amount, a retiro request or cancellation that names nothing on file, a request whose payment cannot be told;
 *  - `waiting`: a mail that books on the first import after the installation has what it lacks
 *    (`BROKER_PLAN_WAITING_CODES`: no checking account on file, a position's earlier history);
 *  - `unrecognised`: mails no template reads, counted by subject pattern, so a new template is
 *    noticed. A first import of years of mail holds hundreds; they are one line each pattern.
 *
 * `overdue`: retiros written from a mail whose bank credit never came. They are printed only: the server
 * holds each as its own condition (`retiro-unlisted:<movement>`).
 *
 * `failures` fail the step: a row that disagrees with the ledger (`conflict`). So does a recognised template whose body misreads (the
 * classifier throws before anything is sent) and a send the server refuses.
 */
import { BROKER_PLAN_WAITING_CODES, INGEST_RUN_STEP_LINE_MAX, ingestNoticeSubject, type BrokerNotificationPlanRow, type BrokerNotificationsApplyDetails, type UnrecognisedBrokerTemplate } from "nw-tracker-contracts";

export type BrokerMailReviewEntry = {
  /** What the entries of one cause share: the notice counts by it. */
  label: string;
  /** The mail and why, for the step's own output. */
  line: string;
};

export type BrokerMailReview = {
  person: BrokerMailReviewEntry[];
  waiting: BrokerMailReviewEntry[];
  unrecognised: UnrecognisedBrokerTemplate[];
  overdue: string[];
  failures: string[];
};

const CODE_LABELS: Record<Exclude<NonNullable<BrokerNotificationPlanRow["code"]>, "portfolio_shares_unstated">, string> = {
  undeclared_account: "an account it names is not on file",
  position_history_missing: "the position's earlier history is not on file",
  goal_name_ambiguous: "two goals share the name",
  goal_name_unconfirmed: "the goal's name may be another name of a tracked goal",
  checking_line_ambiguous: "several checking lines may be it",
  fund_name_unanswered: "no ticker on file for its company name — looked up by itself, again if a lookup fails; nothing to do unless the app asks which it is, under «Needs attention»",
  fund_name_contradicted: "the ticker on file for its company name is contradicted — answer which it is in the app, under «Needs attention»",
};

function rowLine(r: BrokerNotificationPlanRow): string {
  return `${r.occurred_on} ${r.kind} ${r.amount} ${r.currency.toUpperCase()}: ${r.code ? `[${r.code}] ` : ""}${r.detail ?? r.state}`;
}

/** Sorts an applied send's details. */
export function reviewBrokerImport(details: BrokerNotificationsApplyDetails): BrokerMailReview {
  const review: BrokerMailReview = { person: [], waiting: [], unrecognised: details.unrecognised_templates ?? [], overdue: [], failures: [] };
  for (const r of details.planned) {
    if (r.state === "conflict") {
      review.failures.push(rowLine(r));
      continue;
    }
    if (r.state !== "manual" || r.code === "portfolio_shares_unstated") continue; // its own notice (`racional/portfolioShares.ts`)
    const waits = r.code != null && BROKER_PLAN_WAITING_CODES.includes(r.code);
    (waits ? review.waiting : review.person).push({
      label: `${r.kind}: ${r.code ? CODE_LABELS[r.code] : "could not be booked as it stands"}`,
      line: rowLine(r),
    });
  }
  for (const n of details.incomplete) {
    review.person.push({ label: `${n.kind}: the mail states no amount`, line: `${n.occurred_at.slice(0, 10)} ${n.kind} «${n.subject.slice(0, 120)}»: states no amount and nothing fetches it` });
  }
  for (const r of details.pending_arrivals?.requires_manual ?? []) {
    review.person.push({ label: "retiro request: names an account not on file", line: `retiro request «${r.subject}»: ${r.reason}` });
  }
  for (const a of details.pending_arrivals?.ambiguous_payments ?? []) {
    review.person.push({
      label: "retiro request: which payment answers it cannot be told",
      line: `retiro request of ${a.amount} ${a.currency.toUpperCase()} from «${a.from_label}», expected ${a.expected_on}: the retiro paid on ${a.paid_on.join(", ")} may be another request's — cancel by hand, under «Pending arrivals», the one that was not paid`,
    });
  }
  for (const u of details.pending_arrivals?.unmatched_cancellations ?? []) {
    review.person.push({ label: "retiro cancellation: names no one request", line: `retiro cancellation «${u.subject}»: ${u.reason}` });
  }
  for (const o of details.overdue_synthetic_retiros) {
    review.overdue.push(
      `synthesized retiro movement ${o.movement_id} (paid ${o.paid_on}, $${o.amount_clp}) has no bank listing by ${o.deadline ?? o.paid_on} — the wire its mail promised never ` +
        "appeared in any bank feed; verify the checking credit and delete the transfer if the money never arrived"
    );
  }
  return review;
}

/** Entries counted by label, the most first: «3 × deposit: several checking lines may be it». */
function countedLabels(entries: readonly BrokerMailReviewEntry[]): string[] {
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.label, (counts.get(e.label) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([label, n]) => `${n} × ${label}`);
}

/** As many of `items` as fit in `room` characters joined by «; » (always the first), the rest counted. */
function fitted(items: readonly string[], room: number): string {
  const reserve = "; and 999 more".length;
  let text = "";
  for (const [i, item] of items.entries()) {
    const next = text === "" ? item : `${text}; ${item}`;
    if (i > 0 && next.length + reserve > room) return `${text}; and ${items.length - i} more`;
    text = next;
  }
  return text;
}

const BROKER_LABELS = { fintual: "Fintual", racional: "Racional" } as const;

/** The notice's subject: the broker. */
export function brokerMailReviewSubject(broker: "fintual" | "racional"): string {
  return ingestNoticeSubject(broker);
}

/**
 * The broker's one notice, or none when nothing is left: the counts first, then each part's list
 * within the line a report carries.
 */
export function brokerMailReviewNotices(broker: "fintual" | "racional", review: BrokerMailReview): { subject: string; text: string }[] {
  const unread = review.unrecognised.reduce((n, t) => n + t.count, 0);
  if (review.person.length === 0 && review.waiting.length === 0 && unread === 0) return [];
  const head =
    `${BROKER_LABELS[broker]} mail not booked: ${review.person.length} need(s) a person, ${review.waiting.length} wait(s) for the installation, ` +
    `${unread} of no known template. Nothing was written for them; the import lists each one.`;
  const parts: [string, string[]][] = [
    ["Needs a person", countedLabels(review.person)],
    ["Waits for what the installation lacks", countedLabels(review.waiting)],
    [
      `No template reads (${review.unrecognised.length} subject pattern(s); ⚠ names money or a trade)`,
      review.unrecognised.map((t) => `${t.money_words ? "⚠ " : ""}${t.count} × «${t.pattern.slice(0, 80)}»`),
    ],
  ];
  const present = parts.filter(([, items]) => items.length > 0);
  const room = Math.floor((INGEST_RUN_STEP_LINE_MAX - head.length - present.reduce((n, [title]) => n + title.length + 4, 0)) / Math.max(1, present.length));
  const text = [head, ...present.map(([title, items]) => `${title}: ${fitted(items, room)}.`)].join(" ");
  return [{ subject: brokerMailReviewSubject(broker), text: text.slice(0, INGEST_RUN_STEP_LINE_MAX) }];
}

/**
 * The step's exit code: 1 only for a failure. A notification that needs a person, one that waits
 * and a mail no template reads are recorded in the notice and leave it 0.
 */
export function brokerImportExitCode(review: BrokerMailReview, overdueWithdrawal: boolean): 0 | 1 {
  return review.failures.length > 0 || overdueWithdrawal ? 1 : 0;
}
