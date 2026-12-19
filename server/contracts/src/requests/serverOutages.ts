/**
 * `POST /api/ingest/server-outages`: a gap the external heartbeat (`scripts/heartbeat.sh`, docs/push-alerts-plan.md P6)
 * saw between two healthy answers of the server, under the ingest access rules. The server writes one keyless
 * `log` «Server was unreachable from <from> to <to>». Instants are epoch seconds (no zone to misread).
 */
import { z } from "zod";

/** 2020-01-01: any earlier instant is a clock gone wrong, not an outage. */
const SERVER_OUTAGE_MIN_EPOCH_S = 1_577_836_800;
/** A gap longer than this is not reported as one (a Mac off for a month is no «outage» to log). */
const SERVER_OUTAGE_MAX_SPAN_S = 30 * 24 * 3600;

export const serverOutageSchema = z
  .object({
    /** The last second the heartbeat saw the server healthy. */
    from_at: z.number().int().min(SERVER_OUTAGE_MIN_EPOCH_S),
    /** The first healthy answer after the gap. */
    to_at: z.number().int(),
  })
  .strict()
  .refine((o) => o.to_at > o.from_at, { message: "to_at must be after from_at", path: ["to_at"] })
  .refine((o) => o.to_at - o.from_at <= SERVER_OUTAGE_MAX_SPAN_S, { message: "the gap is longer than 30 days", path: ["to_at"] });
export type ServerOutage = z.input<typeof serverOutageSchema>;
