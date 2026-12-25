/**
 * What the bank itself says of a move between two of its client's accounts: it prints it as the client's
 * own traspaso on both («Traspaso Internet a Cta. Cte.» / «Traspaso Internet de Cuenta Vista»), under one
 * day. Amount and day alone also match money that left for a third party and other money that arrived;
 * `scripts/benchmark-mirror-pairs.ts` measures both on the pairs a person settled.
 *
 * It reads the text of a bank document's row (its evidence, `bankRowFacts.ts`), never a note: a row typed by hand
 * or written from a mail says nothing here.
 */
import { CARTOLA_CHECKING_KIND_SLUGS } from "./accountRoles.js";
import { bankRowText, isBankListedRow } from "./bankRowFacts.js";
import { isCheckingCorrienteVistaTraspasoOutflow, isCheckingOwnTraspasoInflow, isCheckingOwnTraspasoOutflow } from "./checkingDescriptionPredicates.js";
import { db } from "./db.js";
import { inStatementOrder, interchangeableRows } from "./interchangeableRows.js";
import { bankPostedOn } from "./movementBankPostings.js";

/** Whether a bank document prints the row as the client's own traspaso, out of the account (a negative amount) or into it. */
export function bankPrintsOwnTraspaso(movementId: number, amount: number): boolean {
  if (!isBankListedRow(movementId)) return false;
  const text = bankRowText(movementId).description;
  return amount < 0 ? isCheckingOwnTraspasoOutflow(text) : isCheckingOwnTraspasoInflow(text);
}

type Leg = { id: number; account_id: number; occurred_on: string; amount: number; currency: string; units_delta: number | null; note: string | null };

export type OwnTraspasoEvidence<L extends Leg> = {
  /**
   * The outflow and inflow the bank prints as one traspaso, the only ones of their amount, day and direction;
   * several equal ones in the order they are listed, when nothing tells them apart (`interchangeableRows.ts`).
   */
  pairs: { out: L; in: L }[];
  /** Whether one bank lists both rows and does not print them as one traspaso of the client's. */
  contradicts: (out: L, inn: L) => boolean;
};

export function ownTraspasoEvidence<L extends Leg>(
  outs: readonly L[],
  ins: readonly L[],
  kindSlugFor: (accountId: number) => string | null,
  /** What the bank and its mail say of a row's other end. */
  statedBy: (l: L, side: "out" | "in") => string
): OwnTraspasoEvidence<L> {
  const issuers = new Map(
    (db.prepare(`SELECT account_id, issuer FROM bank_account_numbers`).all() as { account_id: number; issuer: string }[]).map((r) => [r.account_id, r.issuer])
  );
  const issuerOf = (l: L) => (isBankListedRow(l.id) ? (issuers.get(l.account_id) ?? null) : null);

  /** The product a row's traspaso went to: the outflow names it, the inflow is on it. Null when the row is no own traspaso. */
  const destination = (l: L, side: "out" | "in"): string | null => {
    const text = bankRowText(l.id).description;
    const kind = kindSlugFor(l.account_id);
    if (kind == null || !CARTOLA_CHECKING_KIND_SLUGS.has(kind)) return null;
    if (side === "in") return isCheckingOwnTraspasoInflow(text) ? kind : null;
    if (!isCheckingOwnTraspasoOutflow(text)) return null;
    const to = isCheckingCorrienteVistaTraspasoOutflow(text) ? "cuenta_corriente" : "cuenta_vista";
    return to === kind ? null : to;
  };
  /** The traspaso a row says it is: its two rows say the same, and so do the rows of an equal one. */
  const keys = new Map<number, string | null>();
  const keyOf = (l: L, side: "out" | "in"): string | null => {
    let key = keys.get(l.id);
    if (key === undefined) {
      const issuer = issuerOf(l);
      const to = issuer == null ? null : destination(l, side);
      key = to == null ? null : [issuer, to, l.currency, Math.abs(l.amount), bankPostedOn(l.id, l.account_id), l.occurred_on].join("|");
      keys.set(l.id, key);
    }
    return key;
  };

  const groups = new Map<string, { outs: L[]; ins: L[] }>();
  const groupOf = (key: string) => {
    const g = groups.get(key) ?? { outs: [], ins: [] };
    groups.set(key, g);
    return g;
  };
  for (const o of outs) {
    const key = keyOf(o, "out");
    if (key != null) groupOf(key).outs.push(o);
  }
  for (const i of ins) {
    const key = keyOf(i, "in");
    if (key != null) groupOf(key).ins.push(i);
  }
  const pairs: { out: L; in: L }[] = [];
  for (const g of groups.values()) {
    if (g.outs.length !== g.ins.length) continue;
    const equal = (rows: readonly L[], side: "out" | "in") =>
      interchangeableRows(rows, (l) => {
        const text = bankRowText(l.id);
        return JSON.stringify([text.description, text.document_no, statedBy(l, side)]);
      });
    if (g.outs.length > 1 && !(equal(g.outs, "out") && equal(g.ins, "in"))) continue;
    const ins = inStatementOrder(g.ins);
    for (const [n, out] of inStatementOrder(g.outs).entries()) {
      const inn = ins[n];
      if (inn != null) pairs.push({ out, in: inn });
    }
  }
  return {
    pairs,
    contradicts: (out, inn) => {
      const issuer = issuerOf(out);
      if (issuer == null || issuer !== issuerOf(inn)) return false;
      const key = keyOf(out, "out");
      return key == null || key !== keyOf(inn, "in");
    },
  };
}
