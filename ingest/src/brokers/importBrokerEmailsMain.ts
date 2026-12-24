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
 * Fintual: exits 1 while the server reports a retiro synthesized from a mail whose bank credit
 * never appeared — the wire never arrived, and a phantom credit would be absorbed silently into
 * the next checking-anchor derivation. The failed step is what badges a notification.
 *
 * Fintual: a peso retiro request is kept as a pending arrival (`pending_arrivals`); one naming an
 * account the server cannot resolve, and a cancellation naming no request or several, exit 1.
 *
 * Both: a cash account of the broker's that a mail states and the install lacks is created by the
 * server from that mail (`accounts_created`), so the first import of a new install books by itself.
 * A dividend or a sale of shares no account holds is booked too, on a position created for it:
 * its money is a fact the mail states. The shares no purchase on file accounts for are a recorded
 * state the server lists (`position_openings`), printed here and never a failure: the step exits
 * 0 when they are all that is left. So is the money a cash account spent that no mail brought in
 * (`cash_openings`). What no mail can create is a typed refusal on its row
 * (`code`): `position_history_missing` (a split of shares no account holds). Such a row is
 * `manual` like the others below: it fails the step, and its mail is sent again.
 *
 * Both: exits 1 on a notification the server could not book without a person (`manual`: an
 * unknown fund, an ambiguous holding, …) or that disagrees with the ledger (`conflict`), naming
 * each in the step's problems, which the run's notification lists. A buy or sale of a fund the
 * server has no ticker for is looked up on Yahoo by name and the candidate is printed with it.
 *
 * Fintual's positions (`broker.positions`, the names it prints beside its symbols) are a step of
 * their own, `import:fintual-positions`, run before this one where Fintual is signed in to: this
 * command reads only the staged mail, so it runs on an installation with no Fintual session.
 *
 * Both: sends the broker's staged mails no template reads (`unclassified`); the server keeps each as
 * a condition, «Broker mail not classified», until a template reads it or a person resolves it, and
 * this command exits 1 while one whose subject names money or a trade is still open (a new movement
 * template the classifier misses would otherwise be filed as «not a movement» without a word).
 *
 * Racional: reports the server's crawl decision to the runner (`read_brokers`, `stepResult.ts`),
 * which opens the Racional browser only when it names Racional.
 */
import crypto from "node:crypto";
import { brokerNotificationsKind, type BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { brokerNotificationsFromScan, unclassifiedFromScan } from "./brokerEmail.js";
import { readStagedBrokerEmails } from "./stagedScans.js";
import { logWireBookings } from "../wires/incomingWiresStep.js";
import { describeTickerHint, lookUpTickerHint } from "./tickerLookup.js";

const brokerArg = /^--broker=(fintual|racional)$/.exec(process.argv.find((a) => a.startsWith("--broker=")) ?? "");
if (!brokerArg) throw new Error("usage: importBrokerEmailsMain.ts --broker=fintual|racional [--apply]");
const broker = brokerArg[1] as "fintual" | "racional";
const apply = process.argv.includes("--apply");

async function main(): Promise<number> {
  const { files, scan } = readStagedBrokerEmails();
  const notifications = brokerNotificationsFromScan(scan, broker);
  const unclassified = unclassifiedFromScan(scan, broker);
  const payload = brokerNotificationsKind.payload.parse({ broker, notifications, unclassified });

  let details: BrokerNotificationsApplyDetails;
  try {
    const ids = notifications.map((n) => n.message_id).sort().join("\n");
    const result = await ingestClient().send(brokerNotificationsKind, payload, {
      channel: "email",
      ref: `${broker}-notifications|${crypto.createHash("sha256").update(ids).digest("hex")}`,
      label: `${notifications.length} ${broker} notification(s) from ${files.length} scan file(s)`,
    }, { dryRun: !apply });
    details = result.details as BrokerNotificationsApplyDetails;
  } catch (err) {
    console.error(`FAILED: ${describeIngestFailure(err)}`);
    return 1;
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

  if (details.incomplete.length > 0) {
    console.log("\nStates no amount and nothing fetches it — review by hand:");
    for (const n of details.incomplete) console.log(`  ${n.occurred_at.slice(0, 10)}  ${n.kind}  ${n.subject}`);
  }

  if (details.fetch) {
    const f = details.fetch;
    console.log(
      `\n${f.nudges} notification(s) the crawl describes (${f.answered} already answered). ` +
        (f.needed ? `Needs a browser fetch:\n${f.reasons.map((r) => `  ${r}`).join("\n")}` : "Nothing needs a browser fetch.")
    );
    reportStepResult({ read_brokers: f.needed ? ["racional"] : [] });
  }

  for (const o of details.overdue_synthetic_retiros) {
    console.error(
      `⚠ synthesized retiro movement ${o.movement_id} (paid ${o.paid_on}, $${o.amount_clp}) has no bank ` +
        `listing by ${o.deadline ?? o.paid_on} — the wire its mail promised never appeared in any bank ` +
        `feed; verify the checking credit and delete the transfer if the money never arrived`
    );
  }
  // Dollar withdrawals Fintual confirmed, and the wires that paid them (`bank_account.incoming_wires`).
  const overdueWithdrawal = details.usd_withdrawals ? logWireBookings(details.usd_withdrawals, apply) : false;
  // A notice that disagrees with the ledger (a split's share counts) or that the server could not
  // book without a person (an unknown fund) wrote nothing: a human looks.
  const problems: string[] = [];
  // Money requested and not landed yet: a request naming an account the app cannot resolve, or a
  // cancellation that names no request (or several), changed nothing and is for a person.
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
    for (const r of arrivals.requires_manual) problems.push(`retiro request «${r.subject}»: ${r.reason}`);
    for (const u of arrivals.unmatched_cancellations) problems.push(`retiro cancellation «${u.subject}»: ${u.reason}`);
  }
  // Mails no template reads: each is a condition on the server; one naming money fails the step.
  const open = details.unclassified?.open ?? [];
  if (open.length > 0) {
    console.log(`\nMail no template reads (${open.length}) — open until a template reads it or it is resolved by hand:`);
    for (const u of open) console.log(`  ${u.money_words ? "⚠ " : "  "}${u.subject.slice(0, 100)}`);
  }
  for (const u of open) {
    if (u.money_words) problems.push(`mail no template reads, naming money: «${u.subject.slice(0, 120)}» (resolve ${u.condition_key} if it moved nothing)`);
  }
  for (const r of details.planned) {
    if (r.state !== "conflict" && r.state !== "manual") continue;
    let line = `${r.occurred_on} ${r.kind} ${r.amount} ${r.currency.toUpperCase()}: ${r.code ? `[${r.code}] ` : ""}${r.detail ?? r.state}`;
    if (r.unknown_fund) {
      const hint = describeTickerHint(r.unknown_fund.name, r.unknown_fund.price, await lookUpTickerHint(r.unknown_fund.name));
      console.error(`  ↳ ${hint}`);
      line += ` · ${hint}`;
    }
    problems.push(line);
  }
  if (problems.length > 0) {
    console.error(`\n⚠ ${problems.length} ${broker} notification(s) need a person — nothing was written for them:`);
    for (const p of problems) console.error(`  ${p}`);
    reportStepResult({ problems });
  }
  return details.overdue_synthetic_retiros.length > 0 || overdueWithdrawal || problems.length > 0 ? 1 : 0;
}

process.exitCode = await main();
