import { z } from "zod";

const unbookedSchema = z.record(z.string().regex(/^(payslip-unread|racional-unread):[a-z0-9][a-z0-9_-]*$/), z.number().int().positive());

/** The payslips and Racional movements a notice still says were not booked, as the replay's problems: one line per kind. `unbooked`: the summary's `unbooked_documents`. */
export function unbookedDocumentProblems(unbooked: unknown): string[] {
  return Object.entries(unbookedSchema.parse(unbooked)).map(([kind, n]) => `${n} document(s) or row(s) not booked: ${kind}`);
}
