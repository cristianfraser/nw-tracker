import fs from "node:fs";
import {
  bankAccountIncomingWiresKind,
  type BankAccountIncomingWiresApplyDetails,
  type IncomingWireBookingReport,
  type IncomingWireNotice,
} from "nw-tracker-contracts";
import type { MailSession } from "../email/imapSession.js";
import { readMailStream, type MailStreamRead, type MailStreamSpec } from "../email/mailCursor.js";
import { archiveMails } from "../email/mailFetcher.js";
import { groupDecoded, sendPendingMails, type StreamMail } from "../email/pendingSend.js";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import {
  SANTANDER_WIRE_SUBJECT,
  SECURITY_WIRE_SUBJECT,
  decodeSantanderWireMail,
  decodeSecurityWireMail,
  type WireMail,
} from "./incomingWireMails.js";

export type WireSource = {
  slug: string;
  label: string;
  from: string;
  subject: RegExp;
  dir: string;
  decode: (mail: WireMail) => IncomingWireNotice;
};

export const INCOMING_WIRE_SOURCES: WireSource[] = [
  {
    slug: "security",
    label: "Banco Security wire copies",
    from: "banco@security.cl",
    subject: SECURITY_WIRE_SUBJECT,
    dir: "security-mail-archive",
    decode: decodeSecurityWireMail,
  },
  {
    slug: "santander",
    label: "Santander received payment orders",
    from: "mensajeria@santander.cl",
    subject: SANTANDER_WIRE_SUBJECT,
    dir: "santander-mail-archive",
    decode: decodeSantanderWireMail,
  },
];

const incomingWireArchiveSpec = (s: WireSource) => ({ from: s.from, label: s.label, wantSubject: (subject: string) => s.subject.test(subject), dir: s.dir });

/** The mail stream a wire mailer is read as (`incoming-wires/<slug>`). */
export function incomingWireStreamSpec(source: WireSource, bootstrapDays: number): MailStreamSpec {
  return { ...incomingWireArchiveSpec(source), stream: `incoming-wires/${source.slug}`, bootstrapDays };
}

/**
 * Prints what the server booked and what still waits; returns whether a request is past its pay day
 * (the broker mail import fails on it; the wire mail step does not — the `incoming_wires_settle`
 * step after it reports and fails on it).
 */
export function logWireBookings(r: IncomingWireBookingReport, applied: boolean): boolean {
  for (const b of r.booked) {
    const what = b.already_in_ledger
      ? `already in the ledger as movement ${b.transfer_movement_id}`
      : applied
        ? `movement written from the mail: ${b.transfer_movement_id}, ${b.value_date} US$${b.net_amount} on account ${b.to_account_id}`
        : `would write ${b.value_date} US$${b.net_amount} ${b.from_account_id} → ${b.to_account_id}`;
    log(`  wire: ${what}; fee US$${b.fee_amount}${b.fee_movement_id != null ? ` (movement ${b.fee_movement_id})` : ""}`);
  }
  for (const w of r.waiting) {
    log(`  ${w.overdue ? "OVERDUE" : "waiting"}: withdrawal of US$${w.net_amount} due ${w.due_on} — no wire mail yet`);
  }
  for (const u of r.unmatched) {
    log(`  unmatched wire: ${u.value_date} US$${u.amount} into account ${u.account_id ?? "?"} — no withdrawal request pays it`);
  }
  for (const a of r.ambiguous) log(`  ambiguous: ${a}`);
  return r.waiting.some((w) => w.overdue);
}

/** Movements the answer wrote from wire mails (the transfers it booked now). */
function writtenFrom(d: BankAccountIncomingWiresApplyDetails, dryRun: boolean): number {
  return dryRun ? 0 : d.bookings.booked.filter((b) => !b.already_in_ledger).length;
}

/**
 * The default run: both wire mailers as mail streams (`incoming-wires/<source>`; no cursor yet = one
 * `bootstrapDays` window read), every pending notice sent in one envelope — only when one is
 * pending: booking what the stored notices pay is the `incoming_wires_settle` task. Problems:
 * undecodable mails, a conflict, a failed send, a mail pending for 45 days.
 */
export async function runIncomingWireStreams(
  session: MailSession,
  bootstrapDays: number,
  dryRun: boolean
): Promise<{ problems: string[]; written: number; fresh: number }> {
  const reads: { label: string; read: MailStreamRead }[] = [];
  const mails: StreamMail<WireSource>[] = [];
  for (const source of INCOMING_WIRE_SOURCES) {
    const spec = incomingWireStreamSpec(source, bootstrapDays);
    const read = await readMailStream(session, spec, { dryRun });
    reads.push({ label: spec.label, read });
    mails.push(...read.pending.map((pending) => ({ source, stream: spec.stream, label: spec.label, pending })));
  }
  const client = dryRun ? null : ingestClient();
  const sent = await sendPendingMails({
    reads,
    mails,
    // Held to the contract one by one, so a notice the schema refuses is that mail's problem, not the stream's.
    decode: (m) => {
      const n = m.source.decode(m.pending.mail);
      bankAccountIncomingWiresKind.payload.parse({ notices: [n] });
      return n;
    },
    assemble: (decoded) => groupDecoded(decoded, (n: IncomingWireNotice) => n.message_id),
    perItem: false,
    send: client ? (notices) => client.send(bankAccountIncomingWiresKind, { notices }, { channel: "email", ref: "incoming-wires|pending" }) : null,
  });
  log(`wires: ${mails.length} pending mail(s)`);
  let written = 0;
  for (const a of sent.answers) {
    if (a.result.status === "conflict") continue;
    const d = a.result.details as BankAccountIncomingWiresApplyDetails;
    log(`server: ${d.new_notices} new wire notice(s)`);
    logWireBookings(d.bookings, true);
    written += writtenFrom(d, false);
  }
  for (const p of sent.problems) log(p);
  return { problems: sent.problems, written, fresh: reads.reduce((n, r) => n + r.read.fresh, 0) };
}

/** A window read: fetch, decode and send the window's wire mails (always sent: the send also books). */
export async function runIncomingWires(session: MailSession, fromYmd: string, toYmd: string, dryRun: boolean): Promise<{ failed: number; written: number }> {
  let failed = 0;
  let written = 0;
  const notices: IncomingWireNotice[] = [];
  for (const source of INCOMING_WIRE_SOURCES) {
    const { file } = await archiveMails({ session, ...incomingWireArchiveSpec(source), fromYmd, toYmd, fileName: `window-wires-${fromYmd}_${toYmd}.json` });
    // json-ok: archiveMails wrote this file as ArchivedMail[] (mailFetcher.ts)
    const mails = JSON.parse(fs.readFileSync(file, "utf8")) as WireMail[];
    for (const mail of mails) {
      try {
        notices.push(source.decode(mail));
      } catch (err) {
        log(`UNDECODABLE ${mail.sent_at_chile} «${mail.subject}»: ${err instanceof Error ? err.message : String(err)}`);
        failed++;
      }
    }
  }
  const payload = bankAccountIncomingWiresKind.payload.parse({ notices });
  log(`wires: ${payload.notices.length} notice(s)`);
  try {
    const result = await ingestClient().send(bankAccountIncomingWiresKind, payload, { channel: "email", ref: `incoming-wires|${fromYmd}_${toYmd}` }, { dryRun });
    if (result.status === "conflict") {
      log(`CONFLICT: ${result.message ?? ""}`);
      return { failed: failed + 1, written };
    }
    const d = result.details as BankAccountIncomingWiresApplyDetails;
    log(`server: ${d.new_notices} new wire notice(s)${result.dry_run ? " (report only)" : ""}`);
    logWireBookings(d.bookings, !result.dry_run);
    written += writtenFrom(d, result.dry_run);
  } catch (err) {
    log(`FAILED: ${describeIngestFailure(err)}`);
    failed++;
  }
  return { failed, written };
}
