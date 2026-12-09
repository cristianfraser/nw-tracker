/**
 * Send the banks' transfer mails to the server as `bank_account.transfer_notices`: who each
 * transfer went to or came from. The server stores the notices, pairs each with its bank row, and
 * writes the movement of a fresh transfer whose bank row has not arrived yet — an incoming
 * transfer's credit, a payment to a third party's debit (the checking feed only comes with the
 * 22:00 bank session).
 *
 * Two mailers: Santander, about the client's own transfers and some incoming ones, and Banco de
 * Chile, which mails the recipient of a transfer its clients send (the user's father's wires).
 *
 *   npm run import:transfer-mails -w nw-tracker-ingest                 # new mail + pending (the runs)
 *   npm run import:transfer-mails -w nw-tracker-ingest -- --days=21    # a window read
 *   npm run import:transfer-mails -w nw-tracker-ingest -- --issuer=bancochile --archive=<file.json>
 *   … -- --dry-run                                                      # decode + report only
 *
 * The default run reads each mailer as a mail stream (`email/mailCursor.ts`, streams
 * `transfer-mails/<issuer>` and `incoming-wires/<source>`; no cursor yet = one 21-day window read)
 * and sends each mailer's pending notices in one envelope. Pairing, the movements written from mail,
 * re-dates and the overdue checks run over every STORED notice — after each send, and as the
 * `transfer_notices_settle` / `incoming_wires_settle` tasks the runs call after this step — so no
 * window is resent. A mail leaves pending once its envelope is applied (or it decodes to null); a
 * conflict resends each notice alone, and the conflicting one is reported and released. The step
 * fails on an undecodable mail, a conflict, a failed send or a mail pending for 45 days; what the
 * send's settle finds (a mail-written movement overdue, a re-date conflict, a wire request past its
 * pay day) is printed, and only the settle steps fail on it. `staged` = mails new this run,
 * `inserted` = movements written from mail by this step's sends.
 *
 * The window modes (`--days=N`, `--archive=` with `--issuer=`) touch neither cursor nor pending: the
 * window is staged as `cfraser/<issuer>-mail-archive/window-<from>_<to>.json` and sent whole. A dry
 * run writes neither.
 *
 * Then the dollar wires into the client's accounts (`bank_account.incoming_wires`): Banco
 * Security's copy of the MT103 it sent and Santander's «orden de pago recibida». The server pairs
 * them with the broker's withdrawal request and books the transfer and its fee
 * (`--issuer=wires` runs only these).
 */
import fs from "node:fs";
import {
  bankAccountTransferNoticesKind,
  type BankAccountTransferNoticesApplyDetails,
  type TransferNotice,
} from "nw-tracker-contracts";
import { decodeBancoChileTransferMail } from "../bancochile/transferMails.js";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { readMailStream } from "../email/mailCursor.js";
import { archiveMails, type ArchiveSpec } from "../email/mailFetcher.js";
import { groupDecoded, sendPendingMails } from "../email/pendingSend.js";
import { SANTANDER_TRANSACTIONAL_ARCHIVE } from "../email/santanderMailArchive.js";
import { log } from "../log.js";
import { decodeTransferMail } from "../santander/transferMails.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { runIncomingWires, runIncomingWireStreams } from "../wires/incomingWiresStep.js";

type ArchivedMail = { message_id: string; sent_at_chile: string; subject: string; text: string };

type Source = {
  issuer: "santander" | "bancochile";
  archive: ArchiveSpec;
  decode: (mail: ArchivedMail) => TransferNotice | null;
};

const SOURCES: Source[] = [
  { issuer: "santander", archive: SANTANDER_TRANSACTIONAL_ARCHIVE, decode: decodeTransferMail },
  {
    issuer: "bancochile",
    archive: {
      from: "serviciodetransferencias@bancochile.cl",
      label: "Banco de Chile transfer mails",
      wantSubject: (s) => /^(Transferencias de Fondos de |Aviso de transferencia de fondos)/i.test(s),
      dir: "bancochile-mail-archive",
    },
    decode: decodeBancoChileTransferMail,
  },
];

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/** The default window: a stream's bootstrap and `--days`' default. */
const DEFAULT_DAYS = 21;

function chileToday(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(new Date());
}

/** Movements written from a mail this run (a transfer the bank feed has not listed, a booked wire). */
let writtenFromMail = 0;

/** Print a send's answer: what it stored and what settling the stored notices found. */
function logAnswer(d: BankAccountTransferNoticesApplyDetails): void {
  log(`server: ${d.new_notices} new, ${d.paired} notice(s) paired with a bank row; unpaired ${JSON.stringify(d.unpaired)}`);
  for (const a of d.ambiguous.slice(0, 20)) log(`  ambiguous: ${a}`);
  writtenFromMail += d.synthesized.length;
  for (const s of d.synthesized) log(`  movement written from the mail: ${s.movement_id}, ${s.date} $${s.amount} on account ${s.account_id}`);
  // Printed, not failed on: the `transfer_notices_settle` step after this one reports and fails on these.
  for (const o of d.overdue) log(`  OVERDUE: movement ${o.movement_id} ($${o.amount}, mailed ${o.date}) — no bank feed has listed it by ${o.deadline}`);
  for (const r of d.redated) log(`  re-dated to the mail's day: movement ${r.movement_id}, ${r.from} → ${r.to} (bank day kept as posting)`);
  for (const s of d.redate_skipped) log(`  left on ${s.occurred_on} (mailed ${s.mail_day}): movement ${s.movement_id} — ${s.reason}`);
  for (const c of d.redate_conflicts) log(`  RE-DATE CONFLICT: movement ${c.movement_id} is dated ${c.occurred_on} by another document, its mail says ${c.mail_day}`);
}

/** The default run: each mailer's stream, its pending notices sent in one envelope. */
async function streamSource(session: MailSession, source: Source): Promise<{ problems: string[]; fresh: number }> {
  const spec = { ...source.archive, stream: `transfer-mails/${source.issuer}`, bootstrapDays: DEFAULT_DAYS };
  const read = await readMailStream(session, spec, { dryRun });
  const client = dryRun ? null : ingestClient();
  const sent = await sendPendingMails({
    reads: [{ label: spec.label, read }],
    mails: read.pending.map((pending) => ({ source, stream: spec.stream, label: spec.label, pending })),
    decode: (m) => {
      const n = m.source.decode(m.pending.mail);
      if (n) bankAccountTransferNoticesKind.payload.parse({ issuer: source.issuer, notices: [n] });
      return n;
    },
    assemble: (decoded) => groupDecoded(decoded, (n: TransferNotice) => n.message_id),
    perItem: false,
    send: client
      ? (notices) =>
          client.send(bankAccountTransferNoticesKind, { issuer: source.issuer, notices }, { channel: "email", ref: `${source.issuer}-transfer-mails|pending` })
      : null,
  });
  log(`${source.issuer}: ${read.pending.length} pending mail(s), ${read.fresh} new`);
  for (const a of sent.answers) if (a.result.status !== "conflict") logAnswer(a.result.details as BankAccountTransferNoticesApplyDetails);
  for (const p of sent.problems) log(p);
  return { problems: sent.problems, fresh: read.fresh };
}

/** A window read (or a staged archive): decode, send, report. Returns the number of failures. */
async function windowSource(source: Source, file: string): Promise<number> {
  // json-ok: archiveMails wrote this file as ArchivedMail[] (mailFetcher.ts)
  const mails = JSON.parse(fs.readFileSync(file, "utf8")) as ArchivedMail[];
  const notices = new Map<string, TransferNotice>();
  let failed = 0;
  for (const mail of mails) {
    try {
      const n = source.decode(mail);
      if (n) notices.set(n.message_id, n);
    } catch (err) {
      log(`UNDECODABLE ${mail.sent_at_chile} «${mail.subject}»: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  const payload = bankAccountTransferNoticesKind.payload.parse({ issuer: source.issuer, notices: [...notices.values()] });
  const kinds: Record<string, number> = {};
  for (const n of payload.notices) kinds[n.kind] = (kinds[n.kind] ?? 0) + 1;
  log(`${source.issuer}: ${mails.length} mail(s), ${payload.notices.length} transfer notice(s): ${JSON.stringify(kinds)}`);
  if (dryRun || payload.notices.length === 0) return failed;
  try {
    const result = await ingestClient().send(bankAccountTransferNoticesKind, payload, {
      channel: "email",
      ref: `${source.issuer}-transfer-mails|${file.split("/").pop()}`,
    });
    if (result.status === "conflict") {
      log(`CONFLICT: ${result.message ?? ""}`);
      return failed + 1;
    }
    logAnswer(result.details as BankAccountTransferNoticesApplyDetails);
    return failed;
  } catch (err) {
    log(`FAILED: ${describeIngestFailure(err)}`);
    return failed + 1;
  }
}

async function main(session: MailSession): Promise<number> {
  const issuer = arg("issuer");
  const sources = issuer ? SOURCES.filter((s) => s.issuer === issuer) : SOURCES;
  if (sources.length === 0 && issuer !== "wires") {
    throw new Error(`--issuer must be one of ${[...SOURCES.map((s) => s.issuer), "wires"].join(", ")}`);
  }
  const archive = arg("archive");
  if (archive && sources.length !== 1) throw new Error("--archive needs --issuer");
  const withWires = !issuer || issuer === "wires";

  if (!archive && arg("days") == null) {
    const problems: string[] = [];
    let fresh = 0;
    for (const source of sources) {
      const r = await streamSource(session, source);
      problems.push(...r.problems);
      fresh += r.fresh;
    }
    if (withWires) {
      const wires = await runIncomingWireStreams(session, DEFAULT_DAYS, dryRun);
      problems.push(...wires.problems);
      writtenFromMail += wires.written;
      fresh += wires.fresh;
    }
    reportStepResult({
      staged: fresh,
      ...(dryRun ? {} : { inserted: writtenFromMail }),
      ...(problems.length > 0 ? { problems: problems.slice(0, 20) } : {}),
    });
    return problems.length > 0 ? 1 : 0;
  }

  const days = Number(arg("days") ?? String(DEFAULT_DAYS));
  if (!Number.isInteger(days) || days < 1) throw new Error(`--days must be a positive integer`);
  const to = chileToday();
  const from = new Date(`${to}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - days);
  const fromYmd = from.toISOString().slice(0, 10);
  let failed = 0;
  for (const source of sources) {
    const file =
      archive ?? (await archiveMails({ session, ...source.archive, fromYmd, toYmd: to, fileName: `window-${fromYmd}_${to}.json` })).file;
    failed += await windowSource(source, file);
  }
  if (withWires && !archive) {
    const wires = await runIncomingWires(session, fromYmd, to, dryRun);
    failed += wires.failed;
    writtenFromMail += wires.written;
  }
  if (!dryRun) reportStepResult({ inserted: writtenFromMail });
  return failed > 0 ? 1 : 0;
}

withMailSession(main)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
