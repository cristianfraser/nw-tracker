/**
 * The write stamps and flows of the rows of «Últimos movimientos» (`latestMovementOrder.ts` says
 * how they order), from the database: each row's flow and that flow's first-seen stamp
 * (`flow_first_seen`).
 */
import { db } from "./db.js";
import { flowWriteStampsByFlowId } from "./flows/flowFirstSeen.js";
import type { LatestRowRef, LatestRowSources, LatestWriteStamp } from "./latestMovementOrder.js";

export function latestRowSources(): LatestRowSources {
  let flowOfMovement: Map<number, number> | null = null;
  const flowOf = (ref: LatestRowRef): number | null => {
    if (ref.kind === "none") return null;
    if (ref.kind === "line") return ref.line.flow_id ?? null;
    flowOfMovement ??= new Map(
      (db.prepare(`SELECT id, flow_id FROM movements WHERE flow_id IS NOT NULL`).all() as { id: number; flow_id: number }[]).map(
        (r) => [r.id, r.flow_id]
      )
    );
    return flowOfMovement.get(ref.movementId) ?? null;
  };
  const stampsByFlow = flowWriteStampsByFlowId();

  return {
    flows: (refs) => refs.map(flowOf),
    stamps: (refs): (LatestWriteStamp | null)[] =>
      refs.map((ref) => {
        const flowId = flowOf(ref);
        return flowId === null ? null : (stampsByFlow.get(flowId) ?? null);
      }),
  };
}
