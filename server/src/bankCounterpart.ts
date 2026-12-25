/**
 * The counterpart a bank row prints: who the money went to or came from.
 *
 * Santander writes it into the description of a transfer: a RUT padded to ten characters, then
 * «Transf.», «Transf a» or «Transf de» and the name, any part of which a row may lack. A company's
 * payment («PAGO PROVEEDOR», «P.PROVEEDOR») is written the same way, its name cut short. It is read
 * once, when the row's listing facts are written (`recordBankListingFacts`), into
 * `bank_row_counterparts`, and matchers compare those columns, never the text. A row that is not on
 * file yet is read by the same function, so a line decides the same before and after it is stored.
 *
 * A number is a RUT only when its verifier holds. Without one, a name counts only after «a» or
 * «de»: «Transf. Internet a otro Bancos» names nobody.
 */
import type { Database } from "better-sqlite3";
import { collapseSpaces } from "nw-tracker-contracts";
import { normalizeRut, rutVerifierHolds } from "nw-tracker-contracts/formats/identifiers";

export type BankCounterpart = { rut: string | null; name: string | null };

const WITH_RUT = /^(\d{8,9}[\dk])\s+(?:transf\b\.?\s*(?:(?:a|de)\s+)?|p(?:ago\s+|\.\s*)proveedor\b\s*)(.*)$/i;
/** Where the name goes, a company's payment may repeat the RUT. */
const REPEATED_RUT = /^\d{8,9}[\dk]$/i;
const NAME_ONLY = /^transf\b\.?\s*(?:a|de)\s+(.+)$/i;

/** The counterpart a bank description prints, or null when it prints none. */
export function printedCounterpart(description: string): BankCounterpart | null {
  const text = collapseSpaces(description);
  const withRut = WITH_RUT.exec(text);
  if (withRut?.[1] != null && rutVerifierHolds(withRut[1])) {
    const name = withRut[2] ?? "";
    return { rut: normalizeRut(withRut[1]), name: name === "" || REPEATED_RUT.test(name) ? null : name };
  }
  const name = NAME_ONLY.exec(text)?.[1];
  return name == null ? null : { rut: null, name };
}

/** States a bank row's printed counterpart from its description, replacing what an earlier listing printed. */
export function recordBankCounterpart(movementId: number, description: string, dbHandle: Database): void {
  const c = printedCounterpart(description);
  if (c == null) {
    dbHandle.prepare(`DELETE FROM bank_row_counterparts WHERE movement_id = ?`).run(movementId);
    return;
  }
  dbHandle
    .prepare(
      `INSERT INTO bank_row_counterparts (movement_id, rut, name) VALUES (?, ?, ?)
       ON CONFLICT (movement_id) DO UPDATE SET rut = excluded.rut, name = excluded.name`
    )
    .run(movementId, c.rut, c.name);
}
