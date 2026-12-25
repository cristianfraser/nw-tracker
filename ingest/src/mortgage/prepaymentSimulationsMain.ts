/**
 * Send the prepayment simulations a mortgage lender mailed to the server as
 * `mortgage.prepayment_simulation`: what a prepayment would cost on a stated day. The server only
 * stores them; which bank debit paid one is suggested on the loan's page.
 *
 *   npm run import:mortgage-simulations -w nw-tracker-ingest [-- --dry-run]
 *
 * One mail stream per sender (`email/mailCursor.ts`), one request per document. With no cursor yet the
 * first run reads years back: a prepayment made long ago is matched by the document mailed for it.
 * Reports the documents the server had not seen as `staged`. A document that does not read, a conflict
 * or a failed send fails the step; the others still go.
 */
import { mortgagePrepaymentSimulationKind } from "nw-tracker-contracts";
import { withMailSession, type MailSession } from "../email/imapSession.js";
import { assertDistinctStreams, readMailStream, type MailStreamRead } from "../email/mailCursor.js";
import { sendPendingMails, type StreamMail } from "../email/pendingSend.js";
import { log } from "../log.js";
import { ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { PREPAYMENT_SIMULATION_SOURCES, prepaymentSimulationStreamSpec, simulationsOfMail, type MailedSimulation, type PrepaymentSimulationSource } from "./prepaymentSimulationMails.js";

const dryRun = process.argv.includes("--dry-run");
/** The stream's window and the bound of its full history. */
const BOOTSTRAP_DAYS = 5 * 366;

const describe = ({ payload: p }: MailedSimulation) => `${p.lender} ${p.kind} for ${p.quoted_on}: capital ${p.capital}, total ${p.total}`;

async function main(session: MailSession): Promise<number> {
  const specs = PREPAYMENT_SIMULATION_SOURCES.map((source) => ({ source, spec: { ...prepaymentSimulationStreamSpec(source, BOOTSTRAP_DAYS), fullHistoryDays: BOOTSTRAP_DAYS } }));
  assertDistinctStreams(specs.map((s) => s.spec.stream));
  const reads: { label: string; read: MailStreamRead }[] = [];
  const mails: StreamMail<PrepaymentSimulationSource>[] = [];
  for (const { source, spec } of specs) {
    const read = await readMailStream(session, spec, { dryRun });
    reads.push({ label: spec.label, read });
    mails.push(...read.pending.map((pending) => ({ source, stream: spec.stream, label: spec.label, pending })));
  }
  const client = dryRun ? null : ingestClient();
  const sent = await sendPendingMails({
    reads,
    mails,
    decode: (m) => {
      const found = simulationsOfMail(m.pending.mail, m.source);
      if (dryRun) for (const s of found ?? []) log(`  ${describe(s)} — dry run, not sent`);
      return found;
    },
    assemble: (decoded) => decoded.map(({ decoded: simulations, mail }) => ({ item: { simulations, label: mail.pending.mail.subject }, mails: [mail] })),
    perItem: true,
    // A mail is released once: its last document's answer stands for it, and a conflict or a retry for all.
    send: client
      ? async ([item]) => {
          let last: Awaited<ReturnType<typeof client.send>> | null = null;
          let applied = false;
          for (const s of item?.simulations ?? []) {
            last = await client.send(mortgagePrepaymentSimulationKind, s.payload, { channel: "email", ref: s.ref, label: item!.label });
            log(`  ${describe(s)} — ${last.status}`);
            if (last.status === "conflict" || last.retry) return last;
            applied ||= last.status === "applied";
          }
          if (!last) throw new Error("a mail with no simulation was sent");
          return applied ? { ...last, status: "applied" } : last;
        }
      : null,
  });
  for (const p of sent.problems) log(p);
  const fresh = sent.answers.filter((a) => a.result.status === "applied").length;
  reportStepResult({ staged: fresh, ...(sent.problems.length > 0 ? { problems: sent.problems.slice(0, 20) } : {}) });
  return sent.problems.length > 0 ? 1 : 0;
}

withMailSession(main)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
