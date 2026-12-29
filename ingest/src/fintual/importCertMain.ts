/**
 * Reconcile the Fintual «certificado de transacciones» against the v2 cert accounts: send its
 * transactions to the server as one `fund_account.transactions`.
 *
 * Non-destructive: existing curated movements are the source of truth and are never deleted, and
 * nothing they state is changed. By default the server REPORTS the difference (certificado rows missing
 * from the DB, and DB rows the certificado doesn't cover); --apply ADDS the missing rows, and the cuotas a
 * movement on file lacks.
 *
 * `--automatic` is the polls' form: the server then declares the goals the certificado proves, and writes only
 * on goals declared from documents whose ledger closes on it (`server/src/fintualCertificadoApply.ts`).
 * With no certificado on file it passes, and keeps a notice while Fintual's mails name goals.
 *
 *   npm run import:fintual-cert                       # report only
 *   npm run import:fintual-cert -- --apply            # add missing rows
 *   npm run import:fintual-cert -- --from-inbox       # install a certificado dropped in cfraser/inbox/ first;
 *                                                     # nothing to do when none is there (--dry-run: install nothing)
 *   npm run import:fintual-cert -- --automatic --apply  # what the polls run
 *   IMPORT_MAX_MONTH=2026-06 npm run import:fintual-cert
 *
 * Exit status: non-zero when the CSV is missing or malformed, or the server refuses it or is down.
 */
import { fundAccountTransactionsKind, type FundAccountTransactionsApplyDetails } from "nw-tracker-contracts";
import { brokerNotificationsFromScan } from "../brokers/brokerEmail.js";
import { readStagedBrokerEmails } from "../brokers/stagedScans.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { fundAccountTransactionsPayload, missingCertificadoNotices, resolveFintualCertificadoCsvPath } from "./certificado.js";
import { processFintualCertificadoInboxCsv } from "./certificadoInbox.js";

const apply = process.argv.includes("--apply");
const fromInbox = process.argv.includes("--from-inbox");
const dryRun = process.argv.includes("--dry-run");
const automatic = process.argv.includes("--automatic");
const maxMonth = process.env.IMPORT_MAX_MONTH?.trim() || null;
const short = (account: string) => account.replace(/^import:fintual\|(cert\|key|goal)=/, "");

async function main(): Promise<number> {
  if (fromInbox) {
    const r = processFintualCertificadoInboxCsv({ dryRun });
    if (!r.inboxPath) {
      console.log("No certificado CSV in cfraser/inbox/.");
      return 0;
    }
    console.log(`  ${r.rows} row(s) → ${r.csvPath}${r.archivedTo ? `; archived ${r.archivedTo}` : ""}`);
    if (dryRun) return 0;
  }
  const csvPath = resolveFintualCertificadoCsvPath();
  if (automatic && apply) reportKeyedNotices("fintual-certificado-missing", missingCertificadoNotices(csvPath != null, brokerNotificationsFromScan(readStagedBrokerEmails().scan, "fintual")));
  if (!csvPath && automatic) {
    const why = "no certificado de transacciones is on file";
    console.log(`Fintual certificado: skipped — ${why}`);
    reportStepResult({ nothing_to_do: why });
    return 0;
  }
  if (!csvPath) {
    console.error(
      "Fintual certificado CSV not found. Drop certificado_de_transacciones.csv in cfraser/inbox/ and run " +
        "`npm run import:cfraser-inbox -w nw-tracker-ingest` (or this command with --from-inbox)."
    );
    return 1;
  }
  let res: FundAccountTransactionsApplyDetails;
  try {
    const result = await ingestClient().send(fundAccountTransactionsKind, fundAccountTransactionsPayload(csvPath, { maxMonth, automatic }), {
      channel: "file",
      ref: csvPath.split("/").pop()!,
    }, { dryRun: !apply });
    res = result.details as FundAccountTransactionsApplyDetails;
  } catch (err) {
    console.error(`FAILED — ${describeIngestFailure(err)}`);
    return 1;
  }
  console.log(
    `import:fintual-cert (${apply ? "APPLY" : "report only"}): ` +
      `${res.matched} covered by existing flows, ${res.missing.length} missing from DB, ` +
      `${res.db_only.length} DB flows not in certificado. Source: ${csvPath}`
  );
  for (const note of res.notes ?? []) console.log(`  ${note}`);
  for (const s of res.skipped ?? []) console.log(`  goal ${s.investment_id} «${s.name}»: its ${s.transactions} transaction(s) were not imported — ${s.why}`);
  if (res.filled?.length) {
    console.log(`\n${apply ? "Gave" : "Would give"} its cuotas to ${res.filled.length} movement(s) on file that had none:`);
    for (const f of res.filled) console.log(`  ${f.date}  ${short(f.account)}  ${f.amount_clp}`);
  }
  if (res.differs?.length) {
    console.log(`\n${res.differs.length} movement(s) on file state other cuotas than the certificado (left as they are):`);
    for (const d of res.differs) console.log(`  ${d.date}  ${short(d.account)}  ${d.amount_clp}  [on file ${d.units_on_file}, certificado ${d.units_stated}]`);
  }
  if (res.missing.length > 0) {
    console.log(`\n${apply ? "Added" : "Would add"} ${res.missing.length} missing certificado row(s):`);
    for (const m of res.missing) console.log(`  ${m.date}  ${short(m.account)}  ${m.amount_clp}`);
  }
  if (res.held?.length) {
    console.log(`\n${res.held.length} certificado row(s) not added: their pesos and cuotas stand on an account a mail created under a goal's name — «Needs attention» asks whose name it is:`);
    for (const h of res.held) console.log(`  ${h.date}  ${short(h.account)}  ${h.amount_clp}  [account ${h.on_account_id}]`);
  }
  if (res.db_only.length > 0) {
    console.log(`\n${res.db_only.length} DB flow(s) the certificado does not cover (manual entries / older certs — left untouched):`);
    for (const d of res.db_only) console.log(`  ${d.date}  ${short(d.account)}  ${d.amount_clp}  [${d.kind}]`);
  }
  if (automatic) reportStepResult({ inserted: res.missing.length });
  if (!apply && !automatic && res.missing.length > 0) {
    console.log(`\nRun with --apply to add the ${res.missing.length} missing row(s). Existing rows are never changed.`);
  }
  return 0;
}

process.exitCode = await main();
