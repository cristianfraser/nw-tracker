/**
 * Send the utility bills the providers mailed (ENEL electricity, Metrogas gas, and the building
 * administrations' gastos comunes statements configured in `cfraser/hoa-mail.json`) to the server as
 * `utility.bill`: each becomes its place's bill row on the real-estate page once the charge that
 * paid it is in, with the consumption it states. The server also lists gastos comunes payments no
 * statement accounts for.
 *
 *   npm run import:utility-bills -w nw-tracker-ingest                       # new mail + pending (the runs)
 *   npm run import:utility-bills -w nw-tracker-ingest -- --days=800        # a window read
 *   npm run import:utility-bills -w nw-tracker-ingest -- --from=2024-01-01 --to=2026-10-28
 *   … -- --archive=<enel-x.json>,<metrogas-y.json>                        # staged archives (named <provider>-…)
 *   … -- --dry-run                                                        # decode + report only
 *
 * The default run reads each provider as a mail stream (`email/mailCursor.ts`, stream
 * `utility-bills/<provider>`, a building administration's `<provider>/<sender>`; no cursor yet =
 * one 70-day window read) and sends every pending bill
 * in one envelope: following the stored bills to their charges is the server's
 * `utility_bills_settle` task, and a bill's period is filled from its stored predecessor's
 * announced `next_period`, so nothing depends on resending a window. A mail leaves pending once the
 * envelope is applied (or it decodes to null); a conflict resends each bill alone, and the
 * conflicting one is reported and released; an undecodable mail, a failed send or a mail pending
 * for 45 days fails the step and stays. Reports the mails new this run as `staged` and the bills
 * the server stored as `inserted`.
 *
 * The window modes (`--days=`, `--from= --to=`, `--archive=`) touch neither cursor nor pending: each
 * provider's window is staged as `cfraser/utility-bill-mails/<provider>-<from>_<to>.json` and sent
 * whole; the default window spans two monthly bills, so each bill's period can be read from the one
 * before (`withAnnouncedPeriods`). A dry run writes neither.
 *
 * What the send's settle finds (a bill overdue, a bill disagreeing with its page) is printed, never
 * this step's failure: the `utility_bills_settle` step after it reports and fails on it, once.
 */
import fs from "node:fs";
import { utilityBillKind, type UtilityBillApplyDetails } from "nw-tracker-contracts";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { assertDistinctStreams, readMailStream, type MailStreamRead } from "../email/mailCursor.js";
import { archiveMails, type ArchivedMail } from "../email/mailFetcher.js";
import { sendPendingMails, type StreamMail } from "../email/pendingSend.js";
import { log } from "../log.js";
import { reportStepResult } from "../stepResult.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { decodeHoaStatement, HOA_NOTES_PDF, HOA_STATEMENT_SUBJECT, HOA_UNIT_PDF, loadHoaSenders } from "./hoaStatementMails.js";
import { pendingBills, UTILITY_PROVIDERS, utilityBillsFromDecoded, type DecodedUtilityBill, type UtilityProvider } from "./utilityBillMails.js";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/** The default window: a stream's bootstrap and `--days`' default (two monthly bills). */
const DEFAULT_DAYS = 70;

function chileToday(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(new Date());
}

/** The bill mailers: the utilities, then each configured building administration. */
const PROVIDERS: readonly UtilityProvider[] = [
  ...UTILITY_PROVIDERS,
  ...loadHoaSenders().map((s) => ({
    slug: s.provider,
    from: s.from,
    // One stream per sender: two senders may state one provider's statements (`hoa-mail.json`).
    stream: `${s.provider}/${s.from}`,
    wantSubject: (subject: string) => HOA_STATEMENT_SUBJECT.test(subject),
    pdfAttachment: (filename: string) => HOA_UNIT_PDF.test(filename) || HOA_NOTES_PDF.test(filename),
    decode: (mail: ArchivedMail) => decodeHoaStatement(mail, s.provider),
  })),
];

type TaggedMail = { provider: UtilityProvider; mail: ArchivedMail };

function providerForFile(file: string): UtilityProvider {
  const base = file.split("/").pop() ?? file;
  const p = PROVIDERS.find((x) => base.startsWith(`${x.slug}-`));
  if (!p) throw new Error(`${base}: an archive is named <provider>-… (${PROVIDERS.map((x) => x.slug).join(", ")})`);
  return p;
}

const archiveSpec = (p: UtilityProvider) => ({
  from: p.from,
  label: `${p.slug} bills`,
  wantSubject: p.wantSubject,
  ...(p.pdfAttachment ? { pdfAttachment: p.pdfAttachment } : {}),
  dir: "utility-bill-mails",
});

/** What the send stored and what following the stored bills found (printed; the settle step fails on it). */
function logAnswer(d: UtilityBillApplyDetails): void {
  log(`server: ${d.new_bills} new bill(s)`);
  for (const b of d.bills) {
    log(
      `  ${b.issued_on} ${b.provider} ${b.bill_number} $${b.amount}: ${b.outcome}` +
        `${b.place ? ` · ${b.place} ${b.bill_month}` : ""}${b.expense_entry_id != null ? ` · bill row ${b.expense_entry_id}` : ""}` +
        `${b.message ? ` — ${b.message}` : ""}`
    );
  }
  for (const u of d.unbilled_hoa_payments) {
    log(`  NO STATEMENT for a gastos comunes payment: ${u.day} $${u.amount} ${u.merchant ?? u.purchase_key} (${u.place})`);
  }
}

/** The default run: every provider's stream, its pending bills sent in one envelope. */
async function streamMain(session: MailSession): Promise<number> {
  const reads: { label: string; read: MailStreamRead }[] = [];
  assertDistinctStreams(PROVIDERS.map((x) => `utility-bills/${x.stream ?? x.slug}`));
  const mails: StreamMail<UtilityProvider>[] = [];
  for (const p of PROVIDERS) {
    const spec = { ...archiveSpec(p), stream: `utility-bills/${p.stream ?? p.slug}`, bootstrapDays: DEFAULT_DAYS };
    const read = await readMailStream(session, spec, { dryRun });
    reads.push({ label: spec.label, read });
    mails.push(...read.pending.map((pending) => ({ source: p, stream: spec.stream, label: spec.label, pending })));
  }
  const fresh = reads.reduce((n, r) => n + r.read.fresh, 0);
  const sent = await sendPendingMails({
    reads,
    mails,
    // Held to the contract one by one, so a bill the schema refuses is that mail's problem, not the stream's.
    decode: (m) => {
      const d = m.source.decode(m.pending.mail);
      if (d) utilityBillKind.payload.parse({ bills: [d] });
      return d;
    },
    assemble: (decoded) => {
      const items = pendingBills(decoded);
      utilityBillKind.payload.parse({ bills: items.map((i) => i.item) });
      return items;
    },
    perItem: false,
    send: dryRun ? null : (bills) => ingestClient().send(utilityBillKind, { bills }, { channel: "email", ref: `utility-bill-mails|pending-${chileToday()}` }),
  });
  log(`${mails.length} pending mail(s), ${fresh} new`);
  if (dryRun) for (const m of mails) log(`  pending: ${m.label} ${m.pending.mail.sent_at_chile} «${m.pending.mail.subject}» — dry run, not sent`);
  let inserted = 0;
  for (const a of sent.answers) {
    if (a.result.status === "conflict") continue;
    const d = a.result.details as UtilityBillApplyDetails;
    inserted += d.new_bills;
    logAnswer(d);
  }
  for (const p of sent.problems) log(p);
  reportStepResult({ staged: fresh, inserted, ...(sent.problems.length > 0 ? { problems: sent.problems.slice(0, 20) } : {}) });
  return sent.problems.length > 0 ? 1 : 0;
}

/** A window read (`--days`, `--from`/`--to`) or staged archives: sent whole, no cursor or pending. */
async function windowMails(session: MailSession): Promise<{ mails: TaggedMail[]; ref: string }> {
  const archives = arg("archive");
  if (archives) {
    const files = archives.split(",");
    return {
      // json-ok: an earlier archiveMails file named by --archive
      mails: files.flatMap((f) => (JSON.parse(fs.readFileSync(f, "utf8")) as ArchivedMail[]).map((mail) => ({ provider: providerForFile(f), mail }))),
      ref: files.map((f) => f.split("/").pop()).join(","),
    };
  }
  let fromYmd = arg("from");
  const toYmd = arg("to") ?? chileToday();
  if (!fromYmd) {
    const days = Number(arg("days") ?? String(DEFAULT_DAYS));
    if (!Number.isInteger(days) || days < 1) throw new Error(`--days must be a positive integer`);
    const from = new Date(`${toYmd}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - days);
    fromYmd = from.toISOString().slice(0, 10);
  }
  const mails: TaggedMail[] = [];
  for (const p of PROVIDERS) {
    const { file } = await archiveMails({ session, ...archiveSpec(p), fromYmd, toYmd, fileName: `${p.slug}-${fromYmd}_${toYmd}.json` });
    // json-ok: archiveMails wrote this file as ArchivedMail[] (mailFetcher.ts)
    mails.push(...(JSON.parse(fs.readFileSync(file, "utf8")) as ArchivedMail[]).map((mail) => ({ provider: p, mail })));
  }
  return { mails, ref: `${fromYmd}_${toYmd}` };
}

async function windowMain(session: MailSession): Promise<number> {
  const { mails, ref } = await windowMails(session);
  const decoded: DecodedUtilityBill[] = [];
  let failed = 0;
  for (const { provider, mail } of mails) {
    try {
      const d = provider.decode(mail);
      if (d) decoded.push(d);
    } catch (err) {
      log(`UNDECODABLE ${mail.sent_at_chile} «${mail.subject}»: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  const payload = utilityBillKind.payload.parse({ bills: utilityBillsFromDecoded(decoded) });
  log(`${mails.length} mail(s), ${payload.bills.length} bill(s)`);
  if (dryRun) {
    for (const b of payload.bills) {
      const use = b.kwh != null ? `${b.kwh} kWh` : b.m3 != null ? `${b.m3} m³` : "no reading";
      log(`  ${b.issued_on} ${b.provider} ${b.bill_number} $${b.amount} due ${b.due_on} · ${b.period_from ?? "?"} → ${b.period_to ?? "?"} · ${use}`);
    }
    return failed > 0 ? 1 : 0;
  }
  if (payload.bills.length === 0) return failed > 0 ? 1 : 0;
  try {
    const result = await ingestClient().send(utilityBillKind, payload, { channel: "email", ref: `utility-bill-mails|${ref}` });
    if (result.status === "conflict") {
      log(`CONFLICT: ${result.message ?? ""}`);
      return 1;
    }
    const d = result.details as UtilityBillApplyDetails;
    reportStepResult({ inserted: d.new_bills });
    logAnswer(d);
  } catch (err) {
    log(`FAILED: ${describeIngestFailure(err)}`);
    return 1;
  }
  return failed > 0 ? 1 : 0;
}

const windowMode = ["archive", "from", "to", "days"].some((name) => arg(name) != null);

withMailSession(windowMode ? windowMain : streamMain)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
