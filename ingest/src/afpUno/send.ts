/** Sending AFP UNO's account and certificates to the server, and printing what it answers. */
import fs from "node:fs";
import {
  pensionAccountBalanceKind,
  pensionAccountCertificatesKind,
  type IngestClient,
  type IngestResult,
  type PensionAccountBalanceApplyDetails,
  type PensionAccountCertificatesApplyDetails,
  type PensionValueCheck,
} from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { log } from "../log.js";
import { ingestClient } from "../serverApi.js";
import { balanceEnvelope, certificatesEnvelope, type Home, type StoredSend } from "./account.js";
import { certificateOnlyRead, certificatePair } from "../pensionCertificates/certificatePairs.js";
import { pdfLayoutText } from "../pensionCertificates/certificates.js";

export function printDetails(d: PensionAccountCertificatesApplyDetails, apply: boolean): void {
  for (const f of d.funds) {
    console.log(`  fund ${f.fund} (account ${f.account_id})`);
    for (const r of f.rows) {
      const id = r.movement_id != null ? ` → movement ${r.movement_id}` : "";
      console.log(
        `  ${r.occurred_on ?? "(pending)"}  ${r.period}  ${r.kind.padEnd(22)} ${String(r.pesos).padStart(9)} clp ${r.cuotas.toFixed(2).padStart(7)} cuotas  [${r.state}${id}]${r.detail ? ` ${r.detail}` : ""}`
      );
    }
    if (f.opening_replaced) console.log(`  ${f.opening_replaced.occurred_on}  held before, as the app has it: ${f.opening_replaced.cuotas.toFixed(2)} cuotas, ${f.opening_replaced.pesos} clp — ${apply && d.applied ? "replaced" : "would be replaced"}, with any note on it`);
    if (f.opening) console.log(`  ${f.opening.occurred_on}  held before: ${f.opening.cuotas.toFixed(2)} cuotas, ${f.opening.pesos} clp`);
    if (f.history_not_whole) console.log(`  the years before are not in the account: ${f.history_not_whole}`);
    if (f.earlier_manager_rows > 0) console.log(`  ${f.earlier_manager_rows} row(s) of before that, left out`);
    console.log(`  balance: stated ${f.balance.stated_cuotas.toFixed(4)} cuotas, ledger after this read ${f.balance.ledger_cuotas_after.toFixed(4)}`);
    if (f.value_check) printValueCheck(f.value_check);
  }
  // Said of a dry run and of a refused read too: these two are written whatever the rows say.
  for (const fund of d.accounts_created ?? []) console.log(`  fund ${fund}: a new account${apply ? "" : " would be created"}`);
  for (const p of d.price_days_added ?? []) console.log(`  fund ${p.fund}: ${p.days} day(s) of prices the app lacked, ${p.from} to ${p.to}${apply ? ", stored" : ""}`);
  if (d.applied && apply) console.log(`  → ${d.inserted} row(s) written`);
  for (const p of d.problems) console.log(`  PROBLEM: ${p}`);
}

function printValueCheck(v: PensionValueCheck) {
  console.log(
    v.status === "waiting"
      ? `  value: website ${v.site_pesos} pesos — ${v.detail}`
      : `  value: website ${v.site_pesos} pesos (${v.site_cuotas} × ${v.site_valor_cuota}), app ${v.app_pesos} on ${v.app_day} — ${v.status}${v.status === "mismatch" ? ` (${v.diff_clp})` : ""}`
  );
}

export function printBalance(b: PensionAccountBalanceApplyDetails) {
  for (const f of b.funds) {
    console.log(`\nAFP UNO balance, fund ${f.fund}: website ${f.stated_cuotas.toFixed(4)} cuotas, ledger ${f.ledger_cuotas.toFixed(4)}`);
    if (f.value_check) printValueCheck(f.value_check);
  }
}

/** Says which accounts the site states money in and this read leaves out; returns whether there is any. */
export function reportOtherAccounts(home: Home): boolean {
  if (home.otherAccounts.length === 0) return false;
  console.log(`  PROBLEM: AFP UNO states money in ${home.otherAccounts.join(", ")}, which the app does not read (only CCO, the mandatory account): it is missing from the app`);
  return true;
}

/** The server's report. A document it holds with other figures (a reading sent again after its parser changed) has none. */
function reportOf<T>(result: IngestResult): T {
  if (result.status === "conflict") throw new Error(`the server refused it: ${result.message ?? "conflict"}`);
  if (result.status === "duplicate") log("AFP UNO: the server has this read already — nothing is written now, and what follows is its first answer");
  return result.details as T;
}

type Sender = Pick<IngestClient, "send">;

export async function sendBalance(home: Home, at: Date, dryRun = false, client: Sender = ingestClient()): Promise<PensionAccountBalanceApplyDetails> {
  const { payload, source } = balanceEnvelope(home, at);
  return reportOf(await client.send(pensionAccountBalanceKind, payload, source, { dryRun }));
}

export async function sendCertificates(
  { payload, source }: ReturnType<typeof certificatesEnvelope> | ReturnType<typeof certificateOnlyRead>,
  dryRun: boolean,
  client: Sender = ingestClient()
): Promise<PensionAccountCertificatesApplyDetails> {
  return reportOf(await client.send(pensionAccountCertificatesKind, payload, source, { dryRun }));
}

/**
 * One stored read: the balance, then its certificates. Returns the problems the server named. A whole history's balance
 * is only asked, never recorded: a recorded one is answered as it was first, and the files must be judged anew each time.
 * Certificates whose read kept no account go alone, and the next account is what checks them (`checks`): one the
 * ledger does not reach is a problem.
 */
export async function sendStoredRead(
  { at, home, certificates }: StoredSend,
  opts: { apply: boolean; checks?: boolean; client?: Sender; textOf?: (pdf: Buffer) => string }
): Promise<string[]> {
  const { apply, checks = false, client = ingestClient(), textOf = pdfLayoutText } = opts;
  const text = (file: string) => textOf(fs.readFileSync(file));
  if (home === null) {
    if (!certificates) throw new Error("AFP UNO: neither an account nor certificates to send");
    log(`AFP UNO: the certificates issued ${chileDayOf(at)}${certificates.whole ? ", of the whole life" : ""}, with no reading of the account of that day`);
    const details = await sendCertificates(certificateOnlyRead(certificatePair([text(certificates.contributions), text(certificates.movements)])), !apply, client);
    printDetails(details, apply);
    return details.problems;
  }
  log(`AFP UNO: the account as read ${at.toISOString()}${certificates ? `, with ${certificates.whole ? "the certificates of its whole history" : "that day's certificates"}` : ""}`);
  const balance = await sendBalance(home, at, certificates?.whole ?? false, client);
  printBalance(balance);
  if (!certificates || balance.funds.length === 0) {
    for (const p of balance.problems) console.log(`  PROBLEM: ${p}`);
    if (!balance.certificates_needed) return balance.problems;
    const lacks = "the ledger lacks movements no kept certificate has";
    log(`AFP UNO: ${lacks}`);
    if (!checks) return balance.problems;
    console.log(`  PROBLEM: ${lacks}, and certificates of days with no reading of the account were counted in it`);
    return [...balance.problems, lacks];
  }
  const texts = { contributions: text(certificates.contributions), movements: text(certificates.movements) };
  const details = await sendCertificates(certificatesEnvelope(home, at, texts, balance.funds, certificates.whole), !apply, client);
  printDetails(details, apply);
  return details.problems;
}
