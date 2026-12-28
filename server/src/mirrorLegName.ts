/**
 * The name one side of a mirror pair shows: what describes the row in the rest of the app (the counterparty a transfer
 * mail names, else the bank's text through the catalog, else what the person typed). Never the stored note, whose
 * words depend on whether a mail or the cartola wrote the row first.
 */
import type { ShownName } from "nw-tracker-contracts/dto/flows";
import { isBankListedRow, movementDescription } from "./bankRowFacts.js";
import { transferCounterpartiesByMovementSide } from "./bankTransferNotices.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { checkingMovementDisplayNames, loadDisplayNameContext } from "./expenseDisplayNames.js";
import { shownNameFields, textShownName } from "./expenseShownName.js";
import { bankPrintedText } from "./mirrorCounterparts.js";
import type { LegTransfer } from "./termDepositLines.js";

const nameFacts = () => dbStateMemo("mirror_leg_names", 0, () => ({ counterparties: transferCounterpartiesByMovementSide(), ctx: loadDisplayNameContext([]) }));

/** `transfer`: the transfer the leg already is, whose own row is gone. Null when nothing describes the leg. */
export function mirrorLegName(leg: { id: number; account_id: number; transfer?: LegTransfer }): ShownName | null {
  const { counterparties, ctx } = nameFacts();
  const movementId = leg.transfer?.movement_id ?? leg.id;
  const counterparty = counterparties.get(`${movementId}|${leg.account_id}`);
  const printed = leg.transfer ? leg.transfer.printed : bankPrintedText(leg.id);
  const description = printed ?? (leg.transfer ? "" : movementDescription(leg.id));
  if (!counterparty && description === "") return null;
  // What a person typed is the name as typed: the catalog cleans the bank's text only.
  if (!counterparty && printed == null && !isBankListedRow(movementId)) return textShownName(description);
  const names = checkingMovementDisplayNames(description, leg.account_id, counterparty, ctx);
  if (description === "" && names.display_merchant == null) return null;
  return shownNameFields({ merchant: description, ...names }, `movement ${movementId}`).name;
}
