/**
 * Send store and courier mails about goods on their way to the server as `purchase.shipments`
 * (docs/deliveries-plan.md §2.2; decoders in `shipmentMails.ts`), one request per mail, oldest
 * first so a store's order is on file before its courier's mails.
 *
 *   npm run import:shipment-mails -w nw-tracker-ingest                 # new mail + pending (the runs)
 *   npm run import:shipment-mails -w nw-tracker-ingest -- --days=45    # a window read
 *   … -- --dry-run                                                     # decode + report only
 *
 * The default run reads each sender as a mail stream (`email/mailCursor.ts`, stream
 * `shipment-mails/<source>`; no cursor yet = one 45-day window read) and sends every pending mail of
 * every sender, oldest first. A mail is a document (source ref = its message id): it leaves pending
 * on a final answer (applied, duplicate, a conflict — reported — or decoded to null). A courier mail
 * whose order is not on file yet answers `retry` and stays pending; it is sent once more in the same
 * run after a pass that applied something (the store's mail may be the one), else next run. Reports
 * the mails the server applied for the first time as `staged`. A mail that does not decode, a
 * conflict, a failed send or a mail pending for 45 days fails the step; the other mails still go.
 * `--days=N` is a window read (staged as `cfraser/shipment-mails/<source>-window.json`) that touches
 * neither cursor nor pending; an old mail of a first read that does not decode is recorded in the run's
 * report once and given up on; a dry run writes neither.
 *
 * The default run is the polls' «Shipment check»: once the mails are in, it asks the server which
 * shipments a carrier should read now (`shipments_to_track`) and reports how many as
 * `shipments_due`, so the run leaves «Track shipments» out when none is due. A failed ask is a
 * problem of the step and reports no count (the run then reads the carriers anyway).
 *
 * It also reads the stream `shipment-mails/unread` (`unreadShipmentMails.ts`): new mails with
 * shipping words in the subject from senders no source reads, each reported once as a notice of
 * the step (one per sender), never sent and never kept pending.
 */
import { addDaysIso, chileDayOf } from "nw-tracker-contracts/formats/dates";
import fs from "node:fs";
import { purchaseShipmentsKind, type PurchaseShipmentsApplyDetails, type PurchaseShipmentsPayload } from "nw-tracker-contracts";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { assertDistinctStreams, readMailStream, releasePendingMails, type MailStreamRead } from "../email/mailCursor.js";
import { archiveMails, type ArchivedMail } from "../email/mailFetcher.js";
import { groupDecoded, sendPendingMails, type StreamMail } from "../email/pendingSend.js";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { SHIPMENT_FIRST_READ_DAYS, SHIPMENT_MAIL_SOURCES, shipmentArchiveSpec, shipmentStreamSpec } from "./shipmentMails.js";
import { unreadShipmentMailNotices, unreadShipmentMailQuery } from "./unreadShipmentMails.js";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/** The default window: a stream's bootstrap and `--days`' default. */
const DEFAULT_DAYS = SHIPMENT_FIRST_READ_DAYS;
/**
 * The unread-senders stream reads a month at most, its first read included: it names the senders
 * that write now, and a sender of years ago is nobody to read.
 */
const UNREAD_BOOTSTRAP_DAYS = 30;

type Source = (typeof SHIPMENT_MAIL_SOURCES)[number];
type Decoded = { mail: ArchivedMail; payload: PurchaseShipmentsPayload };

const describe = (p: PurchaseShipmentsPayload) =>
  `${p.sent_at_chile} ${p.store} ${p.order_key}${p.status ? ` ${p.status}` : ""}: ` +
  p.shipments
    .map((s) => `${s.shipment_ref ?? s.label}${s.date ? ` ${s.date.from}${s.date.to !== s.date.from ? `–${s.date.to}` : ""}` : ""}${s.tracking_ref ? ` · ${s.carrier ?? "carrier?"}` : ""}`)
    .join("; ");

/** Senders no source reads, from the new mails of the stream `shipment-mails/unread` (released at once). */
async function unreadSenderNotices(session: MailSession): Promise<string[]> {
  const senders = SHIPMENT_MAIL_SOURCES.map((x) => x.from);
  const stream = "shipment-mails/unread";
  const read = await readMailStream(
    session,
    { gmraw: unreadShipmentMailQuery(senders), label: "unread shipment mails", wantSubject: () => true, dir: "shipment-mails", stream, bootstrapDays: UNREAD_BOOTSTRAP_DAYS, fullHistoryDays: UNREAD_BOOTSTRAP_DAYS },
    { dryRun }
  );
  const notices = unreadShipmentMailNotices(read.pending.map((p) => p.mail), senders);
  if (!dryRun) releasePendingMails(stream, read.pending.map((p) => p.id));
  return notices;
}

/** The default run: every sender's stream, its pending mails sent one by one, oldest first. */
async function streamMain(session: MailSession): Promise<number> {
  const reads: { label: string; read: MailStreamRead }[] = [];
  assertDistinctStreams([...SHIPMENT_MAIL_SOURCES.map((x) => `shipment-mails/${x.slug}`), "shipment-mails/unread"]);
  const mails: StreamMail<Source>[] = [];
  for (const source of SHIPMENT_MAIL_SOURCES) {
    const spec = shipmentStreamSpec(source, DEFAULT_DAYS);
    const read = await readMailStream(session, spec, { dryRun });
    reads.push({ label: spec.label, read });
    mails.push(...read.pending.map((pending) => ({ source, stream: spec.stream, label: spec.label, pending })));
  }
  mails.sort((a, b) => a.pending.mail.sent_at_chile.localeCompare(b.pending.mail.sent_at_chile));
  // Its own search: a failure is a problem of the step, and the shipment mails still go.
  let notices: string[] = [];
  let unreadFailure: string | null = null;
  try {
    notices = await unreadSenderNotices(session);
  } catch (err) {
    unreadFailure = `unread shipment mails: ${err instanceof Error ? err.message : String(err)}`;
  }
  const client = dryRun ? null : ingestClient();
  const sent = await sendPendingMails({
    reads,
    mails,
    decode: (m): Decoded | null => {
      const p = m.source.decode(m.pending.mail);
      return p ? { mail: m.pending.mail, payload: purchaseShipmentsKind.payload.parse(p) } : null;
    },
    assemble: (decoded) => groupDecoded(decoded, (d: Decoded) => d.mail.message_id),
    perItem: true,
    // A parcel of years ago is on its way to nobody: its mail is recorded once, not tried on every poll.
    giveUpOnOld: true,
    send: client ? ([d]) => client.send(purchaseShipmentsKind, d!.payload, { channel: "email", ref: d!.mail.message_id, label: d!.mail.subject }) : null,
  });
  log(`${mails.length} pending shipment mail(s), ${reads.reduce((n, r) => n + r.read.fresh, 0)} new`);
  if (dryRun) for (const m of mails) log(`  pending: ${m.label} ${m.pending.mail.sent_at_chile} «${m.pending.mail.subject}» — dry run, not sent`);
  let fresh = 0;
  for (const a of sent.answers) {
    if (a.result.status === "conflict") continue;
    if (a.result.status === "applied" && !a.result.retry) fresh++;
    const detail = (a.result.details as PurchaseShipmentsApplyDetails | undefined)?.detail ?? "";
    log(`  ${describe(a.items[0]!.item.payload)} — ${a.result.status}${a.result.retry ? " (waiting)" : ""}: ${detail}`);
  }
  const problems = [...sent.problems, ...(unreadFailure ? [unreadFailure] : [])];
  // After the mails: a mail applied above may have made a shipment trackable.
  let due: number | null = null;
  try {
    due = (await (client ?? ingestClient()).shipmentsToTrack({ dry_run: dryRun })).shipments.length;
    log(`${due} shipment(s) due a carrier read`);
  } catch (err) {
    problems.push(`shipments to track: ${describeIngestFailure(err)}`);
  }
  for (const p of problems) log(p);
  for (const n of notices) log(n);
  reportStepResult({
    staged: fresh,
    ...(notices.length > 0 ? { notices: notices.slice(0, 20) } : {}),
    ...(!dryRun && sent.givenUp.length > 0 ? { logged: sent.givenUp.map((l) => `old mail left unread for good: ${l}`) } : {}),
    ...(due != null ? { shipments_due: due } : {}),
    ...(problems.length > 0 ? { problems: problems.slice(0, 20) } : {}),
  });
  return problems.length > 0 ? 1 : 0;
}

/** `--days=N`: a window read, sent mail by mail; no cursor or pending. */
async function windowMain(session: MailSession, days: number): Promise<number> {
  const toYmd = chileDayOf(new Date());
  const fromYmd = addDaysIso(toYmd, -days);

  let failed = 0;
  const problems: string[] = [];
  const decoded: Decoded[] = [];
  for (const source of SHIPMENT_MAIL_SOURCES) {
    const { file } = await archiveMails({ session, ...shipmentArchiveSpec(source), fromYmd, toYmd, fileName: `${source.slug}-window.json` });
    // json-ok: archiveMails wrote this file as ArchivedMail[] (mailFetcher.ts)
    for (const mail of JSON.parse(fs.readFileSync(file, "utf8")) as ArchivedMail[]) {
      try {
        const p = source.decode(mail);
        if (p) decoded.push({ mail, payload: purchaseShipmentsKind.payload.parse(p) });
      } catch (err) {
        const line = `UNDECODABLE ${source.slug} ${mail.sent_at_chile} «${mail.subject}»: ${err instanceof Error ? err.message : String(err)}`;
        log(line);
        problems.push(line);
        failed++;
      }
    }
  }
  decoded.sort((a, b) => a.mail.sent_at_chile.localeCompare(b.mail.sent_at_chile));
  log(`${decoded.length} shipment mail(s)`);
  if (dryRun) {
    for (const d of decoded) log(`  ${describe(d.payload)} — dry run, not sent`);
    return failed > 0 ? 1 : 0;
  }

  const client = ingestClient();
  let fresh = 0;
  for (const d of decoded) {
    try {
      const result = await client.send(purchaseShipmentsKind, d.payload, { channel: "email", ref: d.mail.message_id, label: d.mail.subject });
      if (result.status === "conflict") {
        const line = `${describe(d.payload)} — CONFLICT: ${result.message ?? ""}`;
        log(`  ${line}`);
        problems.push(line);
        failed++;
        continue;
      }
      if (result.status === "applied" && !result.retry) fresh++;
      const detail = (result.details as PurchaseShipmentsApplyDetails | undefined)?.detail ?? "";
      log(`  ${describe(d.payload)} — ${result.status}${result.retry ? " (waiting)" : ""}: ${detail}`);
    } catch (err) {
      const line = `${describe(d.payload)} — FAILED: ${describeIngestFailure(err)}`;
      log(`  ${line}`);
      problems.push(line);
      failed++;
    }
  }
  reportStepResult({ staged: fresh, ...(problems.length > 0 ? { problems: problems.slice(0, 20) } : {}) });
  return failed > 0 ? 1 : 0;
}

async function main(session: MailSession): Promise<number> {
  const daysArg = arg("days");
  if (daysArg == null) return streamMain(session);
  const days = Number(daysArg);
  if (!Number.isInteger(days) || days < 1) throw new Error(`--days must be a positive integer`);
  return windowMain(session, days);
}

withMailSession(main)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
