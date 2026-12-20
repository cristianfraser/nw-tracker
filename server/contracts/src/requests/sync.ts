/** Request bodies of the import-sync panel's write routes (`server/src/routes/sync.ts`). */
import { z } from "zod";
import { INGEST_POLL_KINDS } from "../runs.js";

/** `POST /api/sync/force-stale`: a global sync source (which ones is the server's scheduler list). */
export const syncForceStaleSchema = z.object({ source: z.string().trim().default("") });
export type SyncForceStale = z.input<typeof syncForceStaleSchema>;

/** `POST /api/import-sync/ingest-runs`: run a poll now (nightly, hourly or mail). */
export const manualIngestRunSchema = z.object({
  kind: z.enum(INGEST_POLL_KINDS, {
    error: (issue) => `Unknown ingest run kind: ${typeof issue.input === "string" && issue.input ? issue.input : "(none)"}`,
  }),
});
export type ManualIngestRun = z.input<typeof manualIngestRunSchema>;

/** `POST /api/import-sync/ingest-units`: run one unit of a poll alone, now (the unit's id as the poll's unit table names it; the server refuses an unknown one). */
export const manualIngestUnitRunSchema = z.object({
  poll: z.enum(INGEST_POLL_KINDS, { error: "poll must be nightly, hourly or mail" }),
  unit: z.string({ error: "unit required" }).trim().min(1, { error: "unit required" }),
});
export type ManualIngestUnitRun = z.input<typeof manualIngestUnitRunSchema>;

/** `POST /api/import-sync/generic-unique-merchants`, `PATCH …/:id`: a merchant as printed (normalized by the server). */
export const genericUniqueMerchantSchema = z.object({ merchant: z.string({ error: "merchant required" }) });
export type GenericUniqueMerchant = z.input<typeof genericUniqueMerchantSchema>;

/** `POST /api/messages/resolve`: end an open condition by hand (its `condition_key`). */
export const resolveMessageConditionSchema = z.object({
  condition_key: z.string({ error: "condition_key required" }).trim().min(1, { error: "condition_key required" }),
});
export type ResolveMessageCondition = z.input<typeof resolveMessageConditionSchema>;
