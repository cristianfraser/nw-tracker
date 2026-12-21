/**
 * The demo's triage folder: beside the demo database (`<db>.triage`), never the checkout's
 * `server/data/condition-triage`, which is a live triage's folder on a machine that runs one. The
 * generator writes the demo's shadow record there (`modelTriageStory.ts`), and demo mode points
 * `NW_CONDITION_TRIAGE_DIR` at it at boot (`demoMode.ts`), so the shadow routes serve it.
 * The Render build's `rm -rf …demo.db*` removes it with the database.
 */
import path from "node:path";
import { db } from "../db.js";

export function demoTriageDir(): string {
  const file = (db as unknown as { name: string }).name;
  if (!file || file === ":memory:") throw new Error("the demo triage folder needs a file-backed database");
  return path.resolve(`${file}.triage`);
}
