/**
 * Loaded before each command a document replay starts (`replayScripts`): the captured mails stand in
 * for the mailbox, and the kept lookups for Yahoo. The product has no switch for either, and the
 * replay's command lines are the only ones that load this file.
 */
import { DOCUMENT_REPLAY_WORK_ENV } from "nw-tracker-contracts";
import { replaceSendWithLookups } from "../brokers/tickerLookup.js";
import { replaceMailStreamReader } from "../email/mailCursor.js";
import { resolveCfraserDir } from "../paths.js";
import { readCapturedMailStream } from "./capturedMails.js";
import { sendWithKeptLookups } from "./keptFundNames.js";
import { isInside } from "./places.js";

// Reading the captured mails empties the cache they are in: never an installation's own.
const work = process.env[DOCUMENT_REPLAY_WORK_ENV];
if (!work || !isInside(resolveCfraserDir(), work)) throw new Error("a document replay's step runs only over the replay's own cfraser/");

replaceMailStreamReader(readCapturedMailStream);
replaceSendWithLookups(sendWithKeptLookups);
