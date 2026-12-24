/**
 * Send Santander's monthly cartolas to the server, one `bank_account.statements` per account number.
 * The server imports the periods it does not hold yet.
 *
 *   npm run import:checking-cartolas -w nw-tracker-ingest [-- flags]
 *   npm run import:cuenta-vista-cartolas -w nw-tracker-ingest [-- flags]
 *
 * Flags: --dry-run (report only), --force-reimport (re-import periods already imported),
 * --skip-pdf-parse (read the parsers' last JSON), --only-pdf=a.pdf,b.pdf; cuenta corriente also
 * --xlsx-only, --only-xlsx=a.xlsx,b.xlsx, --dir=<xlsx dir>.
 *
 * `--only-xlsx=` / `--only-pdf=` with an empty list send none of that format; without the flag a
 * full scan sends every document on disk (the explicit cross-check of history).
 *
 * Exit status: non-zero when a cartola could not be read or imported, or the server refused one
 * (the ledger does not agree with it, or it states a month on file differently): each reason is a
 * step problem, listed in the run's notification. Such a cartola stays pending
 * (`cartolaPending.ts`) and the inbox pipeline sends it again on every run until it imports.
 */
import { bankAccountStatementsKind, type BankAccountStatementsApplyDetails } from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { listCartolaPdfs, readCheckingCartolas, readCuentaVistaCartolas, statementsByAccount, statementsTheContractTakes } from "./cartolas.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import {
  isDocumentName,
  nextPendingCartolas,
  pendingAfterFailedSend,
  pendingCartolaNotices,
  pendingCartolaSubjectPrefix,
  readPendingCartolas,
  writePendingCartolas,
  type ReaderFailure,
} from "./cartolaPending.js";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const list = (name: string) =>
  argv
    .find((a) => a.startsWith(`--${name}=`))
    ?.slice(name.length + 3)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const account = argv.find((a) => a.startsWith("--account="))?.slice("--account=".length);

async function main(): Promise<number> {
  if (account !== "checking" && account !== "cuenta-vista") {
    console.error("Usage: --account=checking|cuenta-vista");
    return 2;
  }
  const dryRun = flag("dry-run");
  // The account's pending list, as it stands after this run, is its `cartola-pending` notices.
  const reportPending = () =>
    reportKeyedNotices("cartola-pending", pendingCartolaNotices(account, readPendingCartolas(account)), process.env, { subjectPrefixes: [pendingCartolaSubjectPrefix(account)] });
  const onlyXlsx = list("only-xlsx");
  const onlyPdf = list("only-pdf");
  const raw =
    account === "checking"
      ? readCheckingCartolas({
          dir: argv.find((a) => a.startsWith("--dir="))?.slice("--dir=".length),
          pdf: !flag("xlsx-only"),
          skipPdfParse: flag("skip-pdf-parse"),
          onlyXlsx,
          onlyPdf,
        })
      : readCuentaVistaCartolas({ skipPdfParse: flag("skip-pdf-parse"), onlyPdf });
  // A statement the contract refuses (a cell outside the shared reading) is that document's
  // problem, never the run's: it goes as unreadable (named, pending) and the others are sent.
  const read = statementsTheContractTakes(raw);
  // One envelope per account number; what no reader could read goes with the first.
  const groups = statementsByAccount(read);
  const payloads = (groups.length > 0 ? groups : [{ number: undefined, statements: [] }]).map((g, i) =>
    bankAccountStatementsKind.payload.parse({
      account: { issuer: "santander", product: account === "checking" ? "checking" : "demand_deposit", ...(g.number ? { number: g.number } : {}) },
      force_reimport: flag("force-reimport"),
      statements: g.statements,
      unreadable: i === 0 ? read.unreadable : [],
    })
  );
  // The documents this run asked for: a format without its `--only-…` list is read in full (the
  // PDFs not at all with `--xlsx-only`).
  const pdfRead = account === "cuenta-vista" || !flag("xlsx-only");
  const asked = (doc: string): boolean =>
    /\.xlsx$/i.test(doc) ? (account === "checking" && (onlyXlsx == null || onlyXlsx.includes(doc))) : pdfRead && (onlyPdf == null || onlyPdf.includes(doc));
  const previous = readPendingCartolas(account);
  const now = new Date().toISOString();
  // A PDF reader that failed as a whole comes back as one unreadable entry under a bare tag: the
  // PDFs it was asked for (the `--only-pdf` list; a full scan: every PDF in the account's folder)
  // were read by nobody, and stay pending with its error.
  const wholeFailure = read.unreadable.find((u) => !isDocumentName(u.document));
  const readerFailure: ReaderFailure | null = wholeFailure ? { documents: onlyPdf ?? listCartolaPdfs(account), error: wholeFailure.error } : null;
  const details: Pick<BankAccountStatementsApplyDetails, "files" | "report"> = { files: [], report: [] };
  try {
    for (const payload of payloads) {
      const result = await ingestClient().send(bankAccountStatementsKind, payload, { channel: "file", ref: `${account}-cartolas` }, { dryRun });
      const d = result.details as BankAccountStatementsApplyDetails;
      details.files.push(...d.files);
      details.report.push(...d.report);
    }
  } catch (err) {
    console.error(`FAILED — ${describeIngestFailure(err)}`);
    // Every document of this run waits (one already applied is answered as on file) for the next one, an unreadable one
    // with its own reason (and named as a step problem: the server never saw it).
    const why = describeIngestFailure(err);
    const unreadable = read.unreadable.filter((u) => isDocumentName(u.document));
    if (!dryRun) {
      writePendingCartolas(
        account,
        pendingAfterFailedSend(
          previous,
          [
            ...read.statements.map((s) => ({ document: s.document, status: "not_sent", problem: why })),
            ...unreadable.map((u) => ({ document: u.document, status: "parse_error", problem: u.error })),
            ...(readerFailure?.documents ?? []).map((d) => ({ document: d, status: "parse_error", problem: readerFailure!.error })),
          ],
          now
        )
      );
      reportPending();
    }
    reportStepResult({
      problems: [
        `${account} cartolas not sent: ${why}`,
        ...unreadable.map((u) => `${u.document}: ${u.error}`),
        ...(wholeFailure ? [`${wholeFailure.document}: ${wholeFailure.error}`] : []),
      ],
    });
    return 1;
  }
  const problems: string[] = [];
  for (const f of details.files) {
    if (f.status === "skipped_already_imported") continue;
    if (f.status === "refused") {
      // Nothing of it was written; every reason reaches the run's notification.
      console.error(`  ${f.file} ${f.period_month} REFUSED, nothing written:`);
      for (const p of f.problems) {
        console.error(`    ${p}`);
        problems.push(`${f.file}: ${p}`);
      }
      continue;
    }
    if (f.status === "parse_error") problems.push(`${f.file}${f.period_month ? ` ${f.period_month}` : ""}: ${f.error ?? "could not be read"}`);
    console.log(`  ${f.file} ${f.period_month} ${f.status}${f.movements_imported ? ` (${f.movements_imported} movement(s))` : ""}${f.error ? ` — ${f.error}` : ""}`);
  }
  for (const line of details.report) console.log(line);
  if (!dryRun) {
    const next = nextPendingCartolas(previous, asked, details.files, now, readerFailure);
    writePendingCartolas(account, next.pending);
    reportPending();
    for (const doc of next.resolved) console.log(`  pending cartola ${doc}: imported, no longer pending`);
    const notices = next.dropped.map((doc) => `pending cartola ${doc} was not found on disk: no longer pending`);
    for (const n of notices) console.log(`  ${n}`);
    for (const p of next.pending) console.error(`  PENDING since ${p.since.slice(0, 10)}: ${p.document} (${p.status}) — sent again on every pipeline run`);
    if (notices.length > 0) reportStepResult({ notices });
  }
  if (problems.length > 0) reportStepResult({ problems });
  return problems.length > 0 ? 1 : 0;
}

process.exitCode = await main();
