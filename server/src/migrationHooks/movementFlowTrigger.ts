import type { Database as DatabaseType } from "better-sqlite3";
import { currentFlowInsertTriggerSql } from "../flows/flowTriggerSpecs.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Re-creates the movements flow-insert trigger (`flow_movements_ai`) from the current specs where it
 * differs, keeping every movements trigger in its creation order (`reinstallTableTriggersInOrder`).
 *
 * The hook of a migration that changes the trigger's text (a flow kind added to the contracts'
 * `LEGACY_FLOW_KIND_MAP`, which the boot check `flows/flowTriggerCheck.ts` catches) calls it with its
 * own label: migrations 317 (the `option_*` kinds) and 318 (the currency-neutral kinds) did. A
 * database that already has the current trigger is left as it is. Pure: no `db` import.
 */
export function reinstallMovementFlowInsertTrigger(dbi: DatabaseType, label: string): { reinstalled: boolean } {
  const changed = reinstallTableTriggersInOrder(
    dbi,
    "movements",
    { flow_movements_ai: currentFlowInsertTriggerSql("movements") },
    label
  );
  return { reinstalled: changed.length > 0 };
}
