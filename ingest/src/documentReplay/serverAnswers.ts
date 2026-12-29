/** What the server answered each document a replay's commands sent it, as `recordAnswers.mjs` wrote it down. */
import fs from "node:fs";
import { SOURCE_IDS, type SourceId } from "nw-tracker-contracts";
import { LIDER_ISSUER } from "../lider/cardFeed.js";

export type ServerAnswer = {
  kind: string;
  /** Whose document, for a kind more than one source feeds; null where its payload does not say. */
  source: SourceId | null;
  taken: boolean;
};

export function serverAnswers(file: string): ServerAnswer[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    // json-ok: written by `recordAnswers.mjs`
    const { kind, from, taken } = JSON.parse(line) as { kind: string; from: string | null; taken: boolean };
    return { kind, source: SOURCE_IDS.find((s) => s === (from === LIDER_ISSUER ? "lider" : from)) ?? null, taken };
  });
}
