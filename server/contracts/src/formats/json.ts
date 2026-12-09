import type { z } from "zod";
import { requestIssueMessage } from "../requests/issues.js";

/**
 * Text read as JSON and checked against `schema` in one step: the schema's output, or an `Error`
 * whose message starts with `what` (a short name of the thing read, «Lider fetch config») and
 * names the first failing field. A JSON syntax error throws the same way. Every `JSON.parse` in
 * production code either goes through this or says why it reads data nobody else could have
 * shaped (`// json-ok: <reason>`, `npm run check:conventions`).
 */
export function parseJsonWith<S extends z.ZodType>(schema: S, text: string, what: string): z.output<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${what}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  const result = schema.safeParse(raw, { reportInput: true });
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  if (!issue) throw new Error(`${what}: the schema refused it`);
  throw new Error(`${what}: ${issue.path.length === 0 ? issue.message : requestIssueMessage(issue)}`);
}
