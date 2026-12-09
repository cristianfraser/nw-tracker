/**
 * Send MetLife Hipotecario's «Pago de dividendo realizado» receipts to the server as
 * `mortgage.payment_receipt`: the server records the cuota paid and plants its charge on the card
 * that paid it (`paid_with_card_last4` in `cfraser/metlife-fetch.json` — the mail does not say)
 * until the card's statement prints it.
 *
 *   npm run import:metlife-receipts -w nw-tracker-ingest                 # new mail + pending (the runs)
 *   npm run import:metlife-receipts -w nw-tracker-ingest -- --days=45    # a window read
 *   … -- --dry-run                                                       # decode + report only
 *
 * The default run reads MetLife's receipts as a mail stream (`email/mailCursor.ts`, stream
 * `metlife-receipts`; no cursor yet = one 45-day window read) and sends every pending receipt, one
 * request per mail; a mail leaves pending on a final answer (applied, duplicate, a conflict —
 * reported — or decoded to null). The handler depends on nothing but the receipt, so no window is
 * resent. `--days=N` is a window read (staged as `cfraser/metlife-mail/receipts-window.json`) that
 * touches neither cursor nor pending; a dry run writes neither. Each receipt is its own document
 * (source ref = the message id), so a re-send answers `duplicate`.
 * Reports the receipts the server had not seen as `staged` and the card charges it planted as
 * `inserted`. A receipt mail that does not decode, a conflict, a failed send or a mail pending for
 * 45 days fails the step; the other receipts still go.
 */
import { mortgagePaymentReceiptKind, type MortgagePaymentReceiptApplyDetails } from "nw-tracker-contracts";
import fs from "node:fs";
import { loadBankConfig, requireMetlifeCardLast4 } from "../config.js";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { readMailStream } from "../email/mailCursor.js";
import { archiveMails, type ArchivedMail } from "../email/mailFetcher.js";
import { groupDecoded, sendPendingMails } from "../email/pendingSend.js";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { decodeMetlifePaymentReceipt, isMetlifeReceiptSubject, METLIFE_RECEIPT_SENDER } from "./paymentReceiptMail.js";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/** The default window: a stream's bootstrap and `--days`' default. */
const DEFAULT_DAYS = 45;

const ARCHIVE = {
  from: METLIFE_RECEIPT_SENDER,
  label: "MetLife receipts",
  wantSubject: isMetlifeReceiptSubject,
  dir: "metlife-mail",
};

function chileToday(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(new Date());
}

type Receipt = { mail: ArchivedMail; payload: ReturnType<typeof mortgagePaymentReceiptKind.payload.parse> };

const describe = (p: Receipt["payload"]) =>
  `${p.paid_on} $${p.amount_clp} dividend ${p.dividend_number} (due ${p.due_on}) tx ${p.transaction_id} · card ·${p.card_last4}`;

/** The default run: the MetLife stream's pending receipts, one request per mail. */
async function streamMain(session: MailSession, cardLast4: string): Promise<number> {
  const spec = { ...ARCHIVE, stream: "metlife-receipts", bootstrapDays: DEFAULT_DAYS };
  const read = await readMailStream(session, spec, { dryRun });
  const client = dryRun ? null : ingestClient();
  const sent = await sendPendingMails({
    reads: [{ label: spec.label, read }],
    mails: read.pending.map((pending) => ({ source: null, stream: spec.stream, label: spec.label, pending })),
    decode: (m): Receipt | null => {
      const decoded = decodeMetlifePaymentReceipt(m.pending.mail);
      return decoded ? { mail: m.pending.mail, payload: mortgagePaymentReceiptKind.payload.parse({ ...decoded, card_last4: cardLast4 }) } : null;
    },
    assemble: (decoded) => groupDecoded(decoded, (r: Receipt) => r.mail.message_id),
    perItem: true,
    send: client ? ([r]) => client.send(mortgagePaymentReceiptKind, r!.payload, { channel: "email", ref: r!.mail.message_id, label: r!.mail.subject }) : null,
  });
  log(`${read.pending.length} pending mail(s), ${read.fresh} new`);
  if (dryRun) for (const m of read.pending) log(`  pending: ${m.mail.sent_at_chile} «${m.mail.subject}» — dry run, not sent`);
  let fresh = 0;
  let planted = 0;
  for (const a of sent.answers) {
    if (a.result.status === "conflict") continue;
    const d = a.result.details as MortgagePaymentReceiptApplyDetails;
    if (a.result.status === "applied") {
      fresh++;
      if (d.card_line === "planted") planted++;
    }
    log(`  ${describe(a.items[0]!.item.payload)} — ${a.result.status}: card line ${d.card_line} · ${d.detail}`);
  }
  for (const p of sent.problems) log(p);
  reportStepResult({ staged: fresh, inserted: planted, ...(sent.problems.length > 0 ? { problems: sent.problems.slice(0, 20) } : {}) });
  return sent.problems.length > 0 ? 1 : 0;
}

/** `--days=N`: a window read, sent mail by mail; no cursor or pending. */
async function windowMain(session: MailSession, cardLast4: string, days: number): Promise<number> {
  const toYmd = chileToday();
  const from = new Date(`${toYmd}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - days);
  const { file } = await archiveMails({ session, ...ARCHIVE, fromYmd: from.toISOString().slice(0, 10), toYmd, fileName: "receipts-window.json" });
  // json-ok: archiveMails wrote this file as ArchivedMail[] (mailFetcher.ts)
  const mails = JSON.parse(fs.readFileSync(file, "utf8")) as ArchivedMail[];

  let failed = 0;
  const receipts: Receipt[] = [];
  for (const mail of mails) {
    try {
      const decoded = decodeMetlifePaymentReceipt(mail);
      if (decoded) receipts.push({ mail, payload: mortgagePaymentReceiptKind.payload.parse({ ...decoded, card_last4: cardLast4 }) });
    } catch (err) {
      log(`UNDECODABLE ${mail.sent_at_chile} «${mail.subject}»: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  log(`${mails.length} mail(s), ${receipts.length} receipt(s)`);
  if (dryRun) {
    for (const r of receipts) log(`  ${describe(r.payload)} — dry run, not sent`);
    return failed > 0 ? 1 : 0;
  }

  const client = ingestClient();
  let fresh = 0;
  let planted = 0;
  for (const r of receipts) {
    try {
      const result = await client.send(mortgagePaymentReceiptKind, r.payload, { channel: "email", ref: r.mail.message_id, label: r.mail.subject });
      if (result.status === "conflict") {
        log(`  ${describe(r.payload)} — CONFLICT: ${result.message ?? ""}`);
        failed++;
        continue;
      }
      const d = result.details as MortgagePaymentReceiptApplyDetails;
      if (result.status === "applied") {
        fresh++;
        if (d.card_line === "planted") planted++;
      }
      log(`  ${describe(r.payload)} — ${result.status}: card line ${d.card_line} · ${d.detail}`);
    } catch (err) {
      log(`  ${describe(r.payload)} — FAILED: ${describeIngestFailure(err)}`);
      failed++;
    }
  }
  reportStepResult({ staged: fresh, inserted: planted });
  return failed > 0 ? 1 : 0;
}

async function main(session: MailSession): Promise<number> {
  const cardLast4 = requireMetlifeCardLast4(loadBankConfig("metlife"));
  const daysArg = arg("days");
  if (daysArg == null) return streamMain(session, cardLast4);
  const days = Number(daysArg);
  if (!Number.isInteger(days) || days < 1) throw new Error(`--days must be a positive integer`);
  return windowMain(session, cardLast4, days);
}

withMailSession(main)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
