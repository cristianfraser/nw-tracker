import { FLOW_COLUMNS, FLOW_SOURCES } from "./flowTriggerSpecs.js";

/** What a flow says of its movement; its description stays the one it was written with, as a name filed on it reads. */
const RESTATED = FLOW_COLUMNS.split(",").map((c) => c.trim()).filter((c) => c !== "description");

/**
 * The statement that gives the flows of the movements `where` names (alias `m`) what the insert trigger would give
 * those rows as they are now: a row restated in place is the same money, so its flow may not keep saying what it was.
 * A flow already right is not written.
 */
export function refreshMovementFlowSql(where: string): string {
  const spec = FLOW_SOURCES.find((s) => s.table === "movements");
  if (spec == null) throw new Error("no flow source movements");
  return `WITH now_is (flow_id, ${FLOW_COLUMNS}) AS (SELECT m.flow_id, ${spec.flowValues("m")} FROM movements m WHERE ${where})
    UPDATE flows SET ${RESTATED.map((c) => `${c} = now_is.${c}`).join(", ")} FROM now_is
    WHERE flows.id = now_is.flow_id AND (${RESTATED.map((c) => `flows.${c}`).join(", ")}) IS NOT (${RESTATED.map((c) => `now_is.${c}`).join(", ")})`;
}
