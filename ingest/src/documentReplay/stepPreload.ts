/**
 * Loaded before each command a document replay starts (`replayScripts`): the captured mails stand in
 * for the mailbox, and a fund's name is not looked up. The product has no switch for either, and
 * the replay's command lines are the only ones that load this file.
 */
import { DOCUMENT_REPLAY_WORK_ENV } from "nw-tracker-contracts";
import { replaceMailStreamReader } from "../email/mailCursor.js";
import { resolveCfraserDir } from "../paths.js";
import { readCapturedMailStream } from "./capturedMails.js";
import { isInside } from "./places.js";

// Reading the captured mails empties the cache they are in: never an installation's own.
const work = process.env[DOCUMENT_REPLAY_WORK_ENV];
if (!work || !isInside(resolveCfraserDir(), work)) throw new Error("a document replay's step runs only over the replay's own cfraser/");

replaceMailStreamReader(readCapturedMailStream);

// Expected at every fund without a ticker, so refused before the network guard, which would record it as a finding.
const FUND_NAME_LOOKUP_HOST = "query2.finance.yahoo.com";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === FUND_NAME_LOOKUP_HOST) throw new Error("not asked in a document replay");
  return realFetch(input, init);
};
