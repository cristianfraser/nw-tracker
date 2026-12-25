/**
 * The owner's RUTs: the ones on record (`owner_identity`), else the one the bank's transfer mails state
 * beyond doubt, as the client who sends from an account of the app or as both ends of one transfer. Null
 * when neither says, or the mails state two: then no printed RUT can be told from the owner's.
 */
import { normalizeAccountNumber, normalizeRut } from "nw-tracker-contracts";
import { ownerIdentities } from "./cards/bankDescriptions.js";
import { db } from "./db.js";

export function ownerRuts(): ReadonlySet<string> | null {
  const declared = ownerIdentities("rut").map(normalizeRut);
  if (declared.length > 0) return new Set(declared);
  const tracked = new Set((db.prepare(`SELECT number FROM bank_account_numbers`).pluck().all() as string[]).map(normalizeAccountNumber));
  const stated = new Set<string>();
  const mails = db
    .prepare(`SELECT DISTINCT kind, from_rut, from_account_number, to_rut FROM bank_transfer_notices WHERE from_rut IS NOT NULL`)
    .all() as { kind: string; from_rut: string; from_account_number: string | null; to_rut: string | null }[];
  for (const m of mails) {
    const from = normalizeRut(m.from_rut);
    const sentFromTracked = m.kind !== "incoming" && m.from_account_number != null && tracked.has(normalizeAccountNumber(m.from_account_number));
    if (sentFromTracked || from === normalizeRut(m.to_rut)) stated.add(from);
  }
  return stated.size === 1 ? stated : null;
}
