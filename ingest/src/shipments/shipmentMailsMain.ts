/**
 * Send store and courier mails about goods on their way to the server as `purchase.shipments`
 * (docs/deliveries-plan.md §2.2; decoders in `shipmentMails.ts`), one request per mail, oldest
 * first so a store's order is on file before its courier's mails.
 *
 *   npm run import:shipment-mails -w nw-tracker-ingest                 # the last 45 days (nightly)
 *   npm run import:shipment-mails -w nw-tracker-ingest -- --days=3     # the hourly poll
 *   … -- --dry-run                                                     # decode + report only
 *
 * Each sender's window is staged as `cfraser/shipment-mails/<source>-recent.json` (overwritten each
 * run). A mail is a document (source ref = its message id): a resend answers `duplicate`; a courier
 * mail whose order is not on file yet answers `retry` and is sent again next run. Reports the mails
 * the server applied for the first time as `staged`. A mail that does not decode, a conflict or a
 * failed send fails the step; the other mails still go.
 */
import fs from "node:fs";
import { purchaseShipmentsKind, type PurchaseShipmentsApplyDetails, type PurchaseShipmentsPayload } from "nw-tracker-contracts";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { archiveMails, type ArchivedMail } from "../email/mailFetcher.js";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { SHIPMENT_MAIL_SOURCES } from "./shipmentMails.js";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

function chileToday(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(new Date());
}

async function main(session: MailSession): Promise<number> {
  const days = Number(arg("days") ?? "45");
  if (!Number.isInteger(days) || days < 1) throw new Error(`--days must be a positive integer`);
  const toYmd = chileToday();
  const from = new Date(`${toYmd}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - days);
  const fromYmd = from.toISOString().slice(0, 10);

  let failed = 0;
  const problems: string[] = [];
  const decoded: { mail: ArchivedMail; payload: PurchaseShipmentsPayload }[] = [];
  for (const source of SHIPMENT_MAIL_SOURCES) {
    const { file } = await archiveMails({
      session,
      from: source.from,
      label: `${source.slug} shipment mails`,
      fromYmd,
      toYmd,
      wantSubject: source.wantSubject,
      dir: "shipment-mails",
      fileName: `${source.slug}-recent.json`,
    });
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
  const describe = (p: PurchaseShipmentsPayload) =>
    `${p.sent_at_chile} ${p.store} ${p.order_key}${p.status ? ` ${p.status}` : ""}: ` +
    p.shipments.map((s) => `${s.shipment_ref ?? s.label}${s.date ? ` ${s.date.from}${s.date.to !== s.date.from ? `–${s.date.to}` : ""}` : ""}${s.tracking_ref ? ` · ${s.carrier ?? "carrier?"}` : ""}`).join("; ");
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

withMailSession(main)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
