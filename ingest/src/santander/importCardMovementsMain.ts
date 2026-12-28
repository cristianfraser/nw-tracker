/**
 * Send the card-movement files `fetch:santander` staged to the server, oldest first.
 *
 *   npm run import:santander-movements -w nw-tracker-ingest              # send + archive
 *   npm run import:santander-movements -w nw-tracker-ingest -- --dry-run # parse only
 *
 * Each file becomes one `card.unbilled_movements` payload (`cardFeed.ts`); the server applies it
 * and answers with what it did. A file moves to `imported/` only once the server has applied it;
 * the first failure stops the run and leaves that file and the later ones staged for the next.
 */
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import fs from "node:fs";
import path from "node:path";
import {
  bankAccountBalancesKind,
  cardUnbilledMovementsKind,
  type BankAccountBalancesApplyDetails,
  type CardUnbilledMovementsApplyDetails,
} from "nw-tracker-contracts";
import { resolveMovementsDir } from "../paths.js";
import { sendStaged, WAIT_FOR_ACCOUNT_FLAG } from "../stagedFiles.js";
import { ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { listingJudgedSubjectPrefixes, listingShortNotices, printListingPlan } from "../cards/listingPlanPrint.js";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { reportWaitingFeed } from "./bankFeedWaiting.js";
import { santanderAccountBalances, santanderCardFeedPayload, type SantanderMovementsFile } from "./cardFeed.js";

const dryRun = process.argv.includes("--dry-run");
const dir = resolveMovementsDir("santander");

function stagedFiles(): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^card-movements-.*\.json$/.test(name))
    .sort()
    .map((name) => path.join(dir, name));
}

// Chilean grouping for a CLI log line, not user-facing UI.
const fmt = (n: number) => Math.round(n).toLocaleString("es-CL"); // convention-ok: CLI log

function printDetails(details: CardUnbilledMovementsApplyDetails): void {
  const cupo = details.issuer_balances;
  if (cupo.status === "missing") console.log(`  bank cupo NOT captured — ${cupo.error}`);
  else if (cupo.status !== "absent") {
    console.log(`  bank cupo ${cupo.status}: ${cupo.snapshots} card/currency row(s) observed ${cupo.observed_at}`);
  }
  // Each applied listing judges the cards it lists (only those): a short one stands, the others end.
  reportKeyedNotices("santander-card-listing", listingShortNotices(details), process.env, { subjectPrefixes: listingJudgedSubjectPrefixes(details) });
  for (const card of details.cards) {
    console.log(
      `  account ${card.account} (id ${card.account_id}): ${card.inserted} inserted, ` +
        `${card.skipped_duplicate} duplicate, batch ${card.batch_id ?? "-"}`
    );
    for (const plan of card.plans_created) {
      console.log(
        `    cuota plan created: ${plan.purchase_date} ${plan.merchant} $${fmt(plan.principal_clp)} ` +
          `in ${plan.cuotas} (${plan.kind}), first cuota ${plan.first_due_month}`
      );
    }
    for (const n of card.first_due_nudges) {
      console.log(`    first cuota of plan ${n.purchase_id} (${n.merchant}) ${n.from ?? "unset"} → ${n.to} [${n.rule}]`);
    }
    if (card.cuota_lines_tagged > 0) {
      console.log(`    ${card.cuota_lines_tagged} cuota purchase line(s) tagged (count unknown until the statement)`);
    }
    // The result names each planted payment's own currency: pesos whole, any other with its code.
    const money = (amount: number, currency: string) =>
      isHomeCurrency(currency) ? `$${fmt(amount)}` : `${currency.toUpperCase()} ${amount.toFixed(2)}`;
    // Older servers do not send it.
    const planted = card.planted_payments ?? { replaced: [], confirmed_in_place: [], ambiguous: [] };
    for (const r of planted.replaced) {
      console.log(
        `    planted payment line ${r.planted_line_id} restated as the bank's ${r.bank_line_date} ` +
          `${r.bank_line_merchant} ${money(r.amount, r.currency)}`
      );
    }
    for (const r of planted.confirmed_in_place) {
      console.log(`    planted payment line ${r.planted_line_id} confirmed by the bank (${r.bank_line_merchant} ${money(r.amount, r.currency)})`);
    }
    for (const r of planted.ambiguous) {
      console.log(
        `    AMBIGUOUS planted payment: bank ${r.bank_line_date} ${r.bank_line_merchant} ${money(r.amount, r.currency)} ` +
          `fits planted line(s) ${r.planted_line_ids.join(", ")} — nothing replaced`
      );
    }
    printListingPlan(card);
    for (const r of card.removed_by_mirror ?? []) {
      console.log(
        `    no longer listed by the bank, removed: ${r.date} ${r.merchant} ` +
          (r.amount_usd ? `US$${r.amount_usd}` : `$${fmt(r.amount_clp ?? 0)}`)
      );
    }
    const close = card.close;
    if (!close) continue;
    const usd = close.billed_usd != null ? ` + US$${close.billed_usd.toFixed(2)}` : "";
    console.log(
      `    close ${close.date} (${close.status}): SALDO INICIAL $${fmt(close.billed_clp ?? 0)}${usd}; ` +
        `rows filed under ${close.rows_billing_month}` +
        (close.lines_moved_forward > 0 ? `, ${close.lines_moved_forward} line(s) moved forward` : "")
    );
    const check = close.provisional_check;
    if (check) {
      const gap = check.bank_total_clp - check.app_estimate_clp;
      console.log(
        `    provisional ${close.billing_month}: bank $${fmt(check.bank_total_clp)} vs app estimate ` +
          `$${fmt(check.app_estimate_clp)} (${gap >= 0 ? "+" : ""}${fmt(gap)})`
      );
    }
  }
}

async function main(): Promise<number> {
  const files = stagedFiles();
  if (files.length === 0) {
    console.log(`No fetched movement files in ${dir}. Run: npm run fetch:santander -w nw-tracker-ingest`);
    reportStepResult({ nothing_to_do: "no fetched movement files" });
    if (!dryRun) reportWaitingFeed("santander-cards", null, chileDayOf(new Date()));
    return 0;
  }
  if (dryRun) {
    console.log(`Dry run — ${files.length} file(s) in ${dir}\n`);
    for (const file of files) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as SantanderMovementsFile;
      const payload = cardUnbilledMovementsKind.payload.parse(santanderCardFeedPayload(raw));
      console.log(path.basename(file));
      const balances = santanderAccountBalances(raw);
      if (!balances.payload) console.log(`  bank balances: none — ${balances.reason}`);
      for (const card of payload.cards) {
        const byCurrency = card.lines.reduce<Record<string, number>>((acc, line) => {
          acc[line.currency] = (acc[line.currency] ?? 0) + 1;
          return acc;
        }, {});
        const close = card.close ? `, close ${card.close.date}` : "";
        console.log(`  account ${card.account.number}: ${card.lines.length} lines`, byCurrency, close);
      }
    }
    console.log("\nNothing sent. Re-run without --dry-run to import.");
    return 0;
  }
  const client = ingestClient();
  const { exitCode, sent, waiting } = await sendStaged(files, {
    waitForAccount: process.argv.includes(WAIT_FOR_ACCOUNT_FLAG),
    path: (file) => file,
    async send(file) {
      const name = path.basename(file);
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as SantanderMovementsFile;
      // Validated here too, so a decoding problem names the file before any request.
      const payload = cardUnbilledMovementsKind.payload.parse(santanderCardFeedPayload(raw));
      const balances = santanderAccountBalances(raw);
      const balancesPayload = balances.payload ? bankAccountBalancesKind.payload.parse(balances.payload) : null;
      console.log(name);
      if (!balancesPayload) console.log(`  bank balances: none — ${balances.reason}`);
      const result = await client.send(cardUnbilledMovementsKind, payload, {
        channel: "web_session",
        ref: name,
        label: name,
        ...(Number.isNaN(Date.parse(raw.fetchedAt)) ? {} : { fetched_at: raw.fetchedAt }),
      });
      printDetails(result.details as CardUnbilledMovementsApplyDetails);
      if (balancesPayload) {
        const sentBalances = await client.send(bankAccountBalancesKind, balancesPayload, {
          channel: "web_session",
          ref: name,
          label: name,
          fetched_at: balancesPayload.observed_at,
        });
        const d = sentBalances.details as BankAccountBalancesApplyDetails;
        for (const k of d.known) {
          console.log(`  bank balance: account ${k.account_id} ${k.currency.toUpperCase()} ${k.balance}`);
        }
        if (d.unknown.length > 0) {
          console.log(`  bank balances not declared on any account: ${d.unknown.map((u) => `${u.label} (${u.currency})`).join(", ")}`);
        }
      }
      return result;
    },
    report: () => undefined,
  });
  if (exitCode === 0) {
    // json-ok: the staged file this run just decoded and sent
    const fetchedAt = waiting ? (JSON.parse(fs.readFileSync(waiting.doc, "utf8")) as SantanderMovementsFile).fetchedAt : null;
    reportWaitingFeed("santander-cards", waiting ? { fetchedAt, notKnown: waiting.notKnown } : null, chileDayOf(new Date()));
  }
  if (exitCode === 0) console.log(`\nImported ${sent} of ${files.length} file(s); those moved to ${dir}/imported/`);
  return exitCode;
}

process.exitCode = await main();
