/**
 * Preloaded into every Node process of a document replay, beside `networkGuard.mjs`: what the server
 * answered each document it was sent, one line each in `NW_REPLAY_ANSWERS_LOG` (`serverAnswers.ts` reads
 * it): the kind, the broker or issuer its payload names and whether it was taken, and nothing else of it.
 * In every process, since the inbox's importers are children that load no `stepPreload.ts`.
 */
import fs from "node:fs";

const logFile = process.env.NW_REPLAY_ANSWERS_LOG;
if (!logFile) throw new Error("the replay's record of answers needs NW_REPLAY_ANSWERS_LOG");

const KIND_PATH = /\/api\/ingest\/([a-z0-9_]+\.[a-z0-9_]+)$/;
const send = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const res = await send(input, init);
  const kind = typeof input === "string" ? KIND_PATH.exec(input)?.[1] : undefined;
  if (kind === undefined || init?.method !== "POST") return res;
  const { dry_run, payload } = JSON.parse(init.body);
  if (dry_run === true) return res;
  // A 200 alone does not say it: a conflict is one too.
  const taken = res.ok && (await res.clone().json()).status !== "conflict";
  const from = payload.broker ?? payload.issuer ?? payload.account?.issuer ?? payload.cards?.[0]?.account?.issuer ?? null;
  fs.appendFileSync(logFile, `${JSON.stringify({ kind, from, taken })}\n`);
  return res;
};
