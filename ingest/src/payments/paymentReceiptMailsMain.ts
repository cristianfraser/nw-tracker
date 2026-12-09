/**
 * Send payment processors' receipt mails (Flow, Pago Fácil) and shops' order confirmations
 * (Shopify, Calvin Klein, adidas, Club Dominó, Eventbrite, miCoca-Cola, DynaVap) and municipalities'
 * vehicle permits (Maipú, its PDF) to the server as `payment.processor_receipts`: who each charge actually paid.
 *
 *   npm run import:payment-receipt-mails -w nw-tracker-ingest                       # new mail + pending (the runs)
 *   npm run import:payment-receipt-mails -w nw-tracker-ingest -- --days=400         # a window read
 *   npm run import:payment-receipt-mails -w nw-tracker-ingest -- --from=2015-01-01 --to=2026-10-06
 *   … -- --archive=<flow-x.json>,<shopify-y.json>                                  # staged archives (named <processor>-…)
 *   … -- --dry-run                                                                 # decode + report only
 *
 * The default run reads each processor as a mail stream (`email/mailCursor.ts`, stream
 * `payment-receipts/<processor>`; no cursor yet = one 45-day window read): the mails new since the
 * last run join the processor's pending mails, and every pending receipt is sent in one envelope.
 * The server's pairing is derived when the expense lines are built, so nothing depends on resending
 * a window. A mail leaves pending once the envelope is applied (or it decodes to null); a conflict
 * resends each receipt alone, and the conflicting one is reported and released; an undecodable mail,
 * a failed send or a mail pending for 45 days fails the step and stays. `staged` = mails new this run.
 *
 * The window modes (`--days=`, `--from= --to=`, `--archive=`) touch neither cursor nor pending: each
 * processor's window is staged as `cfraser/payment-receipt-mails/<processor>-<from>_<to>.json` and
 * sent as before. A dry run writes neither.
 */
import fs from "node:fs";
import {
  paymentProcessorReceiptsKind,
  type PaymentProcessorReceiptsApplyDetails,
  type ProcessorReceipt,
} from "nw-tracker-contracts";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { assertDistinctStreams, readMailStream, type MailStreamRead } from "../email/mailCursor.js";
import { archiveMails, type ArchivedMail } from "../email/mailFetcher.js";
import { groupDecoded, sendPendingMails, type StreamMail } from "../email/pendingSend.js";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { PAYMENT_PROCESSORS, type PaymentProcessor } from "./paymentReceiptMails.js";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/** The default window: the bootstrap of a stream, and `--days`' default. */
const DEFAULT_DAYS = 45;

function chileToday(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(new Date());
}

type TaggedMail = { processor: PaymentProcessor; mail: ArchivedMail };

/** An archive's processor, from its file name (`<processor>-…json`). */
function processorForFile(file: string): PaymentProcessor {
  const base = file.split("/").pop() ?? file;
  const p = PAYMENT_PROCESSORS.find((x) => base.startsWith(`${x.slug}-`));
  if (!p) throw new Error(`${base}: an archive is named <processor>-… (${PAYMENT_PROCESSORS.map((x) => x.slug).join(", ")})`);
  return p;
}

const archiveSpec = (p: PaymentProcessor) => ({
  ...(p.gmraw ? { gmraw: p.gmraw } : { from: p.from }),
  label: `${p.slug} receipts`,
  wantSubject: p.wantSubject,
  ...(p.pdfAttachment ? { pdfAttachment: p.pdfAttachment } : {}),
  dir: "payment-receipt-mails",
});

function logAnswer(d: PaymentProcessorReceiptsApplyDetails): void {
  log(`server: ${d.new_receipts} new; ${d.paired} receipt(s) paired with an expense line; unpaired ${JSON.stringify(d.unpaired)}`);
  for (const a of d.ambiguous.slice(0, 20)) log(`  ambiguous: ${a}`);
}

/** The default run: every processor's stream, its pending receipts sent in one envelope. */
async function streamMain(session: MailSession): Promise<number> {
  const reads: { label: string; read: MailStreamRead }[] = [];
  assertDistinctStreams(PAYMENT_PROCESSORS.map((x) => `payment-receipts/${x.slug}`));
  const mails: StreamMail<PaymentProcessor>[] = [];
  for (const p of PAYMENT_PROCESSORS) {
    const spec = { ...archiveSpec(p), stream: `payment-receipts/${p.slug}`, bootstrapDays: DEFAULT_DAYS };
    const read = await readMailStream(session, spec, { dryRun });
    reads.push({ label: spec.label, read });
    mails.push(...read.pending.map((pending) => ({ source: p, stream: spec.stream, label: spec.label, pending })));
  }
  const fresh = reads.reduce((n, r) => n + r.read.fresh, 0);
  const sent = await sendPendingMails({
    reads,
    mails,
    // Held to the contract one by one, so a receipt the schema refuses is that mail's problem, not the envelope's.
    decode: (m) => {
      const r = m.source.decode(m.pending.mail);
      if (r) paymentProcessorReceiptsKind.payload.parse({ receipts: [r] });
      return r;
    },
    assemble: (decoded) => groupDecoded(decoded, (r: ProcessorReceipt) => r.message_id),
    perItem: false,
    send: dryRun
      ? null
      : (receipts) =>
          ingestClient().send(
            paymentProcessorReceiptsKind,
            { receipts },
            { channel: "email", ref: `payment-receipt-mails|pending-${chileToday()}` }
          ),
  });
  log(`${mails.length} pending mail(s), ${fresh} new`);
  if (dryRun) for (const m of mails) log(`  pending: ${m.label} ${m.pending.mail.sent_at_chile} «${m.pending.mail.subject}»`);
  for (const a of sent.answers) if (a.result.status !== "conflict") logAnswer(a.result.details as PaymentProcessorReceiptsApplyDetails);
  for (const p of sent.problems) log(p);
  if (!dryRun) log(`${sent.released} mail(s) left pending with a final answer`);
  reportStepResult({ staged: fresh, ...(sent.problems.length > 0 ? { problems: sent.problems.slice(0, 20) } : {}) });
  return sent.problems.length > 0 ? 1 : 0;
}

/** A window read (`--days`, `--from`/`--to`) or staged archives: sent whole, no cursor or pending. */
async function windowMails(session: MailSession): Promise<{ mails: TaggedMail[]; ref: string }> {
  const archives = arg("archive");
  if (archives) {
    const files = archives.split(",");
    return {
      // json-ok: an earlier archiveMails file named by --archive
      mails: files.flatMap((f) => (JSON.parse(fs.readFileSync(f, "utf8")) as ArchivedMail[]).map((mail) => ({ processor: processorForFile(f), mail }))),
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
  for (const p of PAYMENT_PROCESSORS) {
    const { file } = await archiveMails({ session, ...archiveSpec(p), fromYmd, toYmd, fileName: `${p.slug}-${fromYmd}_${toYmd}.json` });
    // json-ok: archiveMails wrote this file as ArchivedMail[] (mailFetcher.ts)
    mails.push(...(JSON.parse(fs.readFileSync(file, "utf8")) as ArchivedMail[]).map((mail) => ({ processor: p, mail })));
  }
  return { mails, ref: `${fromYmd}_${toYmd}` };
}

async function windowMain(session: MailSession): Promise<number> {
  const { mails, ref } = await windowMails(session);
  const receipts = new Map<string, ProcessorReceipt>();
  let failed = 0;
  for (const { processor, mail } of mails) {
    try {
      const r = processor.decode(mail);
      if (r) receipts.set(r.message_id, r);
    } catch (err) {
      log(`UNDECODABLE ${mail.sent_at_chile} «${mail.subject}»: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  const payload = paymentProcessorReceiptsKind.payload.parse({ receipts: [...receipts.values()] });
  const by: Record<string, number> = {};
  for (const r of payload.receipts) by[r.processor] = (by[r.processor] ?? 0) + 1;
  log(`${mails.length} mail(s), ${payload.receipts.length} receipt(s): ${JSON.stringify(by)}`);
  if (dryRun) {
    for (const r of payload.receipts) log(`  ${r.paid_at_chile} ${r.processor} ${r.amount} → ${r.payee.name}${r.concept ? ` · ${r.concept}` : ""}`);
    return failed > 0 ? 1 : 0;
  }
  if (payload.receipts.length === 0) return failed > 0 ? 1 : 0;
  try {
    const result = await ingestClient().send(paymentProcessorReceiptsKind, payload, {
      channel: "email",
      ref: `payment-receipt-mails|${ref}`,
    });
    if (result.status === "conflict") {
      log(`CONFLICT: ${result.message ?? ""}`);
      return 1;
    }
    logAnswer(result.details as PaymentProcessorReceiptsApplyDetails);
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
