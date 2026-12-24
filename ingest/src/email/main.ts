/**
 * Fetch broker notification e-mails into `cfraser/broker-emails/`.
 *
 *   npm run fetch:emails                 # since the watermark (an inbox never read: its full history, `firstRun.ts`)
 *   npm run fetch:emails -- --since=30   # read the last 30 days, whatever the watermark
 *   npm run fetch:emails -- --no-mark    # do not advance the watermark (safe re-read)
 *
 * Classification lives on the nw-tracker side (`npm run check:broker-emails`), so this only
 * puts metadata on disk.
 */
import { fetchBrokerEmails } from "./fetch.js";
import { withMailSession } from "./imapSession.js";
import { brokerFromSender } from "../brokers/brokerEmail.js";
import { log } from "../log.js";
import { reportStepResult } from "../stepResult.js";

const argv = process.argv.slice(2);
const sinceRaw = argv.find((a) => a.startsWith("--since="))?.split("=")[1];
const sinceDays = Number(sinceRaw);

withMailSession(async (session) => {
  const r = await fetchBrokerEmails(session, {
    sinceDays: Number.isFinite(sinceDays) && sinceDays > 0 ? sinceDays : undefined,
    markSeen: !argv.includes("--no-mark"),
  });
  if (r.emails.length === 0) log("no new broker e-mail");
  const brokers = new Set(r.emails.map((e) => brokerFromSender(e.sender)).filter((b) => b != null));
  reportStepResult({ staged: r.emails.length, mail_brokers: [...brokers].sort() });
  process.exitCode = 0;
}).catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
