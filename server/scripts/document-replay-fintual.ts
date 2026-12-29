/**
 * Loaded into a document replay's server alone (`replayMain.ts`): Fintual's public endpoints are answered from
 * the reference database (`src/documentReplayFintual.ts`). Every other request meets the replay's walls.
 */
import fs from "node:fs";
import path from "node:path";
import { DOCUMENT_REPLAY_WORK_ENV } from "nw-tracker-contracts";
import { FINTUAL_ANSWERS_FILE, fintualPublicAnswer, type ReferenceSerie } from "../src/documentReplayFintual.js";

const work = process.env[DOCUMENT_REPLAY_WORK_ENV];
if (!work) throw new Error("only a document replay's server loads this");
// json-ok: written by document-replay.ts init
const series = JSON.parse(fs.readFileSync(path.join(work, FINTUAL_ANSWERS_FILE), "utf8")) as ReferenceSerie[];
const reach = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const answer = fintualPublicAnswer(input instanceof Request ? input.url : String(input), series);
  return answer === null ? reach(input, init) : Response.json(answer);
};
