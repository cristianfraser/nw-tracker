/**
 * Send one broker's money notifications to the server (`broker.notifications`).
 *
 *   npm run import:fintual-emails -w nw-tracker-ingest              # report only
 *   npm run import:fintual-emails -w nw-tracker-ingest -- --apply   # write
 *   npm run import:racional-emails -w nw-tracker-ingest [-- --apply]
 *
 * Every money mail the broker sent that is still staged goes, each run: the server books what is
 * complete and not yet in the ledger, so re-sending is idempotent and a mail that could not be
 * booked yet is retried by being sent again.
 *
 * What it leaves unbooked is sorted by `brokerMailReview.ts`, whose header says what each part
 * means. Recorded states never fail the step: a mail a person must settle (`manual`: a company name
 * with no ticker, two checking lines a deposit may be, a retiro request naming an account not on file, …), a
 * mail that waits for the installation (no checking account on file yet, a position's earlier
 * history) and the mails no template reads (counted by subject pattern). They are the broker's one
 * notice, `ingest-notice:broker-mail-review:<broker>`, which ends on the run that finds none; a
 * report-only run raises and ends nothing.
 *
 * It exits 1 only for a real failure: a recognised template whose body misreads (the classifier
 * throws), a send the server refuses, a notice that disagrees with the ledger (`conflict`), a
 * Fintual retiro synthesized from a mail whose bank credit never appeared (the wire never arrived,
 * and a phantom credit would be absorbed silently into the next checking-anchor derivation), a
 * dollar withdrawal past its pay day with no wire.
 *
 * Both: a cash account of the broker's that a mail states and the install lacks is created by the
 * server from that mail (`accounts_created`), so the first import of a new install books by itself.
 * A dividend or a sale of shares no account holds is booked too, on a position created for it:
 * its money is a fact the mail states. The shares no purchase on file accounts for are a recorded
 * state the server lists (`position_openings`), printed here, as is the money a cash account spent that no mail brought in
 * (`cash_openings`). A deposit whose debit checking
 * already lists is matched to that line, which becomes the transfer (`promoted`).
 *
 * A buy or sale whose company name the server has no ticker for is looked up on Yahoo's public pages
 * (`tickerLookup.ts`) and the mails are sent once more with the answer: the server books the trade when
 * that settles the name, else asks the person in the app.
 *
 * Fintual's positions (`broker.positions`, the names it prints beside its symbols) are a step of
 * their own, `import:fintual-positions`, run before this one where Fintual is signed in to: this
 * command reads only the staged mail, so it runs on an installation with no Fintual session.
 *
 * Racional: reports the server's crawl decision to the runner (`read_brokers`, `stepResult.ts`),
 * which opens the Racional browser only when it names Racional.
 */
import crypto from "node:crypto";
import { brokerNotificationsKind, type BrokerNotificationsApplyDetails, type BrokerNotificationsPayload } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { brokerImportExitCode, brokerMailReviewNotices, brokerMailReviewSubject, reviewBrokerImport } from "./brokerMailReview.js";
import { brokerNotificationsFromScan, unclassifiedFromScan } from "./brokerEmail.js";
import { recordListedTradesWanted, recordMailsWaiting, rowsWaiting } from "./mailsWaiting.js";
import { portfolioSharesNotices, unsizedPurchases } from "../racional/portfolioShares.js";
import { listStagedRacionalReads } from "../racional/stagedReads.js";
import { readStagedBrokerEmails } from "./stagedScans.js";
import { logWireBookings } from "../wires/incomingWiresStep.js";
import { sendWithLookups } from "./tickerLookup.js";

const brokerArg = /^--broker=(fintual|racional)$/.exec(process.argv.find((a) => a.startsWith("--broker=")) ?? "");
if (!brokerArg) throw new Error("usage: importBrokerEmailsMain.ts --broker=fintual|racional [--apply]");
const broker = brokerArg[1] as "fintual" | "racional";
const apply = process.argv.includes("--apply");

/** The second send's details with what only the first one could report: what it wrote. */
function withFirstSend(first: BrokerNotificationsApplyDetails, second: BrokerNotificationsApplyDetails): BrokerNotificationsApplyDetails {
  for (const r of first.planned) {
    if (r.state !== "manual" && r.state !== "duplicate") console.log(`  ${r.occurred_on}  ${r.kind} ${r.amount} ${r.currency}  ${r.legs ?? "(no legs)"}  [${r.state}] in the first send`);
  }
  const created = [...(first.accounts_created ?? []), ...(second.accounts_created ?? [])];
  return { ...second, written: first.written + second.written, ...(created.length > 0 ? { accounts_created: created } : {}) };
}

async function main(): Promise<number> {
  const { files, scan } = readStagedBrokerEmails();
  const notifications = brokerNotificationsFromScan(scan, broker);
  const unclassified = unclassifiedFromScan(scan, broker);
  const payload = brokerNotificationsKind.payload.parse({ broker, notifications, unclassified });

  const ids = notifications.map((n) => n.message_id).sort().join("\n");
  const send = async (mails: BrokerNotificationsPayload): Promise<BrokerNotificationsApplyDetails> => {
    const result = await ingestClient().send(brokerNotificationsKind, mails, {
      channel: "email",
      ref: `${broker}-notifications|${crypto.createHash("sha256").update(ids).digest("hex")}`,
      label: `${notifications.length} ${broker} notification(s) from ${files.length} scan file(s)`,
    }, { dryRun: !apply });
    return result.details as BrokerNotificationsApplyDetails;
  };

  let details: BrokerNotificationsApplyDetails;
  try {
    const { first, second } = await sendWithLookups(payload, send);
    details = second?.details ?? first;
    for (const l of second?.lookups ?? []) {
      const settled = details.fund_names_resolved?.find((r) => r.name === l.name);
      const failed = l.result.status === "failed" ? ` (the lookup failed: ${l.result.error})` : "";
      console.log(`  «${l.name}» ${settled ? `${apply ? "is" : "would be"} ${settled.symbol}: one US listing has the name and traded at the mail's price` : `is not certain: asked in the app, or looked up again first${failed}`}`);
    }
    // What the first send wrote is on file for the second: say it all.
    if (apply && second != null) details = withFirstSend(first, second.details);
  } catch (err) {
    console.error(`FAILED: ${describeIngestFailure(err)}`);
    return 1;
  }

  if (apply) {
    const waiting = rowsWaiting(details.planned);
    recordMailsWaiting(broker, waiting);
    if (broker === "fintual") recordListedTradesWanted(details.listed_trades_wanted === true);
    // A portfolio's purchase is not kept in that state: only the crawl's list can end its wait, so the runner sends the
    // mails again after a list, and the mail poll does not import on every run while the portfolio is held.
    const unsized = unsizedPurchases(details.planned);
    reportStepResult({ mails_waiting: waiting + unsized.length });
    if (broker === "racional") {
      reportStepResult({ racional_lists_staged: listStagedRacionalReads().length });
      reportKeyedNotices("racional-portfolio-shares", portfolioSharesNotices(unsized));
    }
  }
  for (const a of details.accounts_created ?? []) {
    console.log(`  ${apply ? "created" : "would create"} the account «${a.name}» (${a.import_key}): a mail states it and none was on file`);
  }
  for (const r of details.planned) {
    const units = r.units ? ` · ${r.units} units` : "";
    console.log(
      `  ${r.occurred_on}  ${r.kind.padEnd(16)} ${String(r.amount).padStart(12)} ${r.currency}  ${r.legs ?? "(no legs)"}${units}  ` +
        `[${r.state}]${r.detail ? ` ${r.detail}` : ""}`
    );
  }
  if (details.planned.length === 0) console.log(`No ${broker} movements in the staged e-mail.`);
  const writable = details.planned.filter((r) => r.state !== "duplicate" && r.state !== "manual").length;
  console.log(apply ? `\nImported ${details.written} movement(s).` : `\nReport only — ${writable} would be written. Re-run with --apply.`);

  if (details.covered?.length) console.log(`${details.covered.length} notification(s) another mail's movement stands for (announcements, repeats).`);

  for (const o of details.cash_openings ?? []) {
    console.log(
      `  cash account ${o.account_id}: ${o.currency.toUpperCase()} held before ${o.first_day} is not on file` +
        (o.implied_amount != null ? ` (at least ${o.implied_amount})` : "") +
        " — recorded, to be supplied by its funding document, the broker's read or on its page"
    );
  }
  for (const o of details.position_openings ?? []) {
    console.log(
      `  position ${o.account_id}: shares held before ${o.known_from_day ?? "any purchase on file"} are not on file` +
        (o.implied_units != null ? ` (at least ${o.implied_units})` : "") +
        " — recorded, to be supplied by its document, the broker's read or on its page"
    );
  }

  if (details.fetch) {
    const f = details.fetch;
    console.log(
      `\n${f.nudges} notification(s) the crawl describes (${f.answered} already answered). ` +
        (f.needed ? `Needs a browser fetch:\n${f.reasons.map((r) => `  ${r}`).join("\n")}` : "Nothing needs a browser fetch.")
    );
    reportStepResult({ read_brokers: f.needed ? ["racional"] : [] });
  }

  // Dollar withdrawals Fintual confirmed, and the wires that paid them (`bank_account.incoming_wires`).
  const overdueWithdrawal = details.usd_withdrawals ? logWireBookings(details.usd_withdrawals, apply) : false;
  // Money requested and not landed yet (`pending_arrivals`).
  const arrivals = details.pending_arrivals;
  if (arrivals) {
    for (const w of arrivals.written) {
      console.log(`  pending arrival ${w.id}: ${w.amount} ${w.currency.toUpperCase()} expected ${w.expected_on} [${w.state}]`);
    }
    for (const l of arrivals.landed) console.log(`  pending arrival ${l.id} landed (movement ${l.movement_id ?? "—"})`);
    for (const c of arrivals.cancelled) console.log(`  pending arrival ${c.id} cancelled by its mail`);
    if (arrivals.expired.length > 0) {
      console.log(`  ${arrivals.expired.length} past request(s) with nothing that landed them stored as expired (first import)`);
    }
  }
  const review = reviewBrokerImport(details);
  if (review.unrecognised.length > 0) {
    console.log(`\nMail no template reads, by subject pattern — listed in the broker's notice until a template reads it:`);
    for (const t of review.unrecognised) console.log(`  ${t.money_words ? "⚠ " : "  "}${String(t.count).padStart(4)} × ${t.pattern.slice(0, 100)}  (latest ${t.latest_on})`);
  }
  if (review.waiting.length > 0) {
    console.log(`\n${review.waiting.length} ${broker} notification(s) wait for what the installation lacks — each says what, and books on the first import after it is on file:`);
    for (const e of review.waiting) console.log(`  ${e.line}`);
  }
  if (review.person.length > 0) {
    console.log(`\n${review.person.length} ${broker} notification(s) need a person — nothing was written for them:`);
    for (const e of review.person) console.log(`  ${e.line}`);
  }
  // Recorded states are the broker's one notice; a report-only run judged nothing.
  if (apply) reportKeyedNotices("broker-mail-review", brokerMailReviewNotices(broker, review), process.env, { subjectPrefixes: [brokerMailReviewSubject(broker)] });
  for (const line of review.overdue) console.log(`⚠ ${line}`);
  if (review.failures.length > 0) {
    console.error(`\n⚠ ${review.failures.length} ${broker} failure(s):`);
    for (const p of review.failures) console.error(`  ${p}`);
    reportStepResult({ problems: review.failures });
  }
  return brokerImportExitCode(review, overdueWithdrawal);
}

process.exitCode = await main();
