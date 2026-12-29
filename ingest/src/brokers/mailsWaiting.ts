/**
 * Which broker's staged mails the last applied import left waiting for something the installation may
 * get later (`cfraser/.broker-mail-waiting.json`): an account not on file, a position's earlier
 * history, the ticker of a company name, which the person answers in the app. Such a mail books by
 * being sent again, so the mail poll imports a broker listed here although no new mail came. A row
 * only a person can settle otherwise is not counted: it would keep every mail poll importing for good.
 */
import fs from "node:fs";
import path from "node:path";
import { BROKER_PLAN_ANSWERED_CODES, BROKER_PLAN_WAITING_CODES, type BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { z } from "zod";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { lastReadingAt } from "../rawReadings.js";

export type MailBroker = "fintual" | "racional";

const waitingSchema = z.object({ fintual: z.number().int().nonnegative().optional(), racional: z.number().int().nonnegative().optional() }).strict();

const waitingFile = (): string => path.join(resolveCfraserDir(), ".broker-mail-waiting.json");

function readWaiting(): z.infer<typeof waitingSchema> {
  const file = waitingFile();
  return fs.existsSync(file) ? parseJsonWith(waitingSchema, fs.readFileSync(file, "utf8"), file) : {};
}

/** The planned rows a later import may book by itself. */
export function rowsWaiting(planned: readonly BrokerNotificationPlanRow[]): number {
  return planned.filter((r) => r.state === "manual" && r.code != null && (BROKER_PLAN_ANSWERED_CODES.includes(r.code) || BROKER_PLAN_WAITING_CODES.includes(r.code))).length;
}

/** Keep what an applied import of `broker`'s mails left waiting. */
export function recordMailsWaiting(broker: MailBroker, count: number): void {
  ensureDir(resolveCfraserDir());
  writeFileAtomic(waitingFile(), `${JSON.stringify({ ...readWaiting(), [broker]: count })}\n`);
}

/** There while a Fintual trade waits for its name's ticker and the server wants the list Fintual keeps of its trades. */
const listWantedFile = (): string => path.join(resolveCfraserDir(), ".fintual-listed-trades-wanted");

/** Keep whether the server wanted Fintual's list after an applied import of its mails (`listed_trades_wanted`): the wallet read reads it then. The file's date is since when. */
export function recordListedTradesWanted(wanted: boolean): void {
  if (!wanted) return fs.rmSync(listWantedFile(), { force: true });
  if (listedTradesWanted()) return;
  ensureDir(resolveCfraserDir());
  writeFileAtomic(listWantedFile(), "");
}

export const listedTradesWanted = (): boolean => fs.existsSync(listWantedFile());

/** The wallet is read after each import of new mail and every hour: twice that is a list that does not come. */
const LIST_COMES_WITHIN_MS = 2 * 60 * 60_000;

/**
 * Whether a list the server wants is about to be read: Fintual answered a signed-in read just now (so an install that never
 * signed in, or whose session ended, waits for nothing; the goals do not tell, an old API token still gets them) and the list has not been wanted for long.
 */
export function listedTradesComing(now = Date.now()): boolean {
  const answered = lastReadingAt("fintual", "goals");
  if (answered == null || now - answered.getTime() > LIST_COMES_WITHIN_MS) return false;
  return !listedTradesWanted() || now - fs.statSync(listWantedFile()).mtimeMs <= LIST_COMES_WITHIN_MS;
}

/** The brokers with mails waiting. */
export function brokersWithMailsWaiting(): ReadonlySet<MailBroker> {
  const waiting = readWaiting();
  return new Set((["fintual", "racional"] as const).filter((b) => (waiting[b] ?? 0) > 0));
}
