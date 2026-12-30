import fs from "node:fs";
import path from "node:path";
import { IngestRequestError, type IngestResult } from "nw-tracker-contracts";
import { log } from "./log.js";
import { ensureDir } from "./paths.js";
import { describeIngestFailure, ingestAccountNotKnown } from "./serverApi.js";
import { reportStepResult } from "./stepResult.js";

/**
 * The one send → archive loop of the commands that hand staged documents to the server. A sent
 * document (a file or a capture folder) the server is done with moves to `imported/` beside it;
 * one it may answer differently later (`retry`) or that conflicts stays staged.
 */

/** Move `from` (file or folder) into `dir` under `name`; an earlier copy there is replaced. */
export function archiveSent(from: string, dir: string, name = path.basename(from)): string {
  const to = path.join(ensureDir(dir), name);
  if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(from, to);
  return to;
}

/**
 * The runner's tries of a bank import (`importBankFeeds`, `runner/molecules.ts`): a document that names a
 * card or account not on file yet waits, staged, and the step passes. Without the flag (a run by hand) the
 * same refusal fails.
 */
export const WAIT_FOR_ACCOUNT_FLAG = "--wait-for-account";

/** `waiting`: the document the loop stopped at under `waitForAccount`, and what the server does not know. */
export type SendStagedOutcome<D = unknown> = { exitCode: 0 | 1; sent: number; conflicts: number; waiting?: { doc: D; notKnown: string } };

/** The problem of a document the server answered with a conflict: nothing of it was written, and the answer may carry no details. */
export function conflictProblem(name: string, result: IngestResult): string {
  return `${name}: conflict — ${result.message ?? "the server gave no reason"}`;
}

/**
 * Send `docs` one by one, in order. The first request that fails (server down, refusal) stops
 * the loop with exit 1: the rest wait for the next run. With `onAnsweredFailure`, a failure the
 * server answered fails only its document, which stays staged, and the loop goes on (exit 1). A conflict is logged and counted, the
 * document stays staged for a human, and the loop goes on: `send` and `report` read no details of it.
 */
export async function sendStaged<D>(
  docs: readonly D[],
  o: {
    /** The staged file or folder. */
    path(doc: D): string;
    send(doc: D): Promise<IngestResult>;
    /** Where it goes once done; default `<its folder>/imported/<its name>`. */
    archive?(doc: D): { dir: string; name: string };
    report(doc: D, result: IngestResult, archivedTo: string | null): void;
    /** For documents independent of each other: one the server refuses holds back none of the others. */
    onAnsweredFailure?(doc: D, err: IngestRequestError): void;
    /** A document whose card or account is not on file yet waits, staged: no failure, and the loop goes on. */
    onAccountNotKnown?(doc: D, notKnown: string): void;
    /** {@link WAIT_FOR_ACCOUNT_FLAG}: stop at a document whose account is not on file yet, report it as waiting, and pass. */
    waitForAccount?: boolean;
  }
): Promise<SendStagedOutcome<D>> {
  const out: SendStagedOutcome<D> = { exitCode: 0, sent: 0, conflicts: 0 };
  for (const doc of docs) {
    const file = o.path(doc);
    let result: IngestResult;
    try {
      result = await o.send(doc);
    } catch (err) {
      const notKnown = o.waitForAccount || o.onAccountNotKnown ? ingestAccountNotKnown(err) : null;
      if (notKnown != null) {
        log(`WAITING ${path.basename(file)}: ${notKnown}`);
        if (o.onAccountNotKnown) {
          o.onAccountNotKnown(doc, notKnown);
          continue;
        }
        reportStepResult({ waiting_for_account: true, nothing_to_do: `waits for an account not on file yet: ${notKnown}` });
        out.waiting = { doc, notKnown };
        return out;
      }
      log(`FAILED ${path.basename(file)}: ${describeIngestFailure(err)}`);
      out.exitCode = 1;
      if (o.onAnsweredFailure && err instanceof IngestRequestError) {
        o.onAnsweredFailure(doc, err);
        continue;
      }
      return out;
    }
    out.sent++;
    if (result.status === "conflict") {
      out.conflicts++;
      log(`CONFLICT ${path.basename(file)}: ${result.message ?? ""}`);
      for (const c of result.conflicts ?? []) log(`  ${c.message}`);
    }
    const done = result.status !== "conflict" && !result.retry && !result.dry_run;
    const target = o.archive?.(doc) ?? { dir: path.join(path.dirname(file), "imported"), name: path.basename(file) };
    const archivedTo = done ? archiveSent(file, target.dir, target.name) : null;
    o.report(doc, result, archivedTo);
  }
  return out;
}
