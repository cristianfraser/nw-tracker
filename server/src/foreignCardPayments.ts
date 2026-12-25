/**
 * A foreign-currency account's debit that paid a card's debt in the same currency (a dollar debt paid in
 * dollars): the debit its statement lists (`foreignAccountStatements.ts`) becomes the `pago_tarjeta`
 * transfer to the card, in place. The peso twin is `ccPaymentMirrors.ts`, which pairs by the debit's
 * wording. These debits have none: paid at a branch, the bank files the payment as a cash withdrawal. So the proof is all
 * the card's, and to the coin:
 *
 * - **a payment**: a payment line of the card's stream in that currency, or its statement's dated header
 *   payment, inside `MATCH_WINDOWS.payment_mirror` of the debit;
 * - **a statement total** ({@link statementTotalProofs}): the card's statement whose period holds the
 *   debit says it was paid exactly that (its ABONO) and prints no line for it.
 *
 * One debit, one proof: with several of either, none is paired and a person decides. A proof that another
 * payment on file or a purchase of the currency in pesos (`COMPRA DE DIVISAS`) can explain is none.
 * Run by the `cc_payment_mirrors` task, once the run's card and bank documents are all in.
 */
import { dayWithinWindow } from "nw-tracker-contracts";
import { cardPaymentDebitConflict } from "./flows/mirrorLegFlows.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { parseDdMmYyToIso } from "./ccInstallmentPayBy.js";
import { divisasDebitCouldPay, foreignPaymentEvidenceNoPesoDebitPays } from "./ccPaymentMirrors.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { fromMinorIn, toMinorIn } from "./displayUnits.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { FLOW_KIND_PAGO_TARJETA } from "./movementFlowType.js";
import { redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { movementWrite, promoteSingleLegToTransfer } from "./movementWrites.js";

type Debit = { movement_id: number; account_id: number; currency: string; amount_minor: number; posted_on: string; note: string | null };

type Proof = {
  card_account_id: number;
  currency: string;
  amount_minor: number;
  kind: "payment" | "statement_total";
  credited_on: string;
  /** The days the debit can have been posted on. */
  fits(day: string): boolean;
};

export type ForeignCardPayment = { movement_id: number; posted_on: string; card_account_id: number | null; proof: Proof["kind"] | null; problem: string | null };

const listDebits = (): Debit[] =>
  db
    .prepare(
      `SELECT m.id AS movement_id, m.account_id, m.currency, ABS(r.amount_minor) AS amount_minor, r.posted_on, m.note
       FROM foreign_account_statement_rows r JOIN movements m ON m.id = r.movement_id
       WHERE r.amount_minor < 0 AND m.account_id IS NOT NULL ORDER BY r.posted_on, m.id`
    )
    .all() as Debit[];

/** The payments the cards date, by a line or a header, that nothing else on file made. */
const paymentProofs = (): Proof[] =>
  foreignPaymentEvidenceNoPesoDebitPays().map((e) => ({
    card_account_id: e.cc_account_id,
    currency: e.currency,
    amount_minor: toMinorIn(e.amount_foreign, e.currency),
    kind: "payment",
    credited_on: e.pago_iso,
    fits: (d) => dayWithinWindow(d, e.pago_iso, MATCH_WINDOWS.payment_mirror),
  }));

/**
 * The card's statements in the currency that total what was paid (ABONO) and print no payment, header or
 * credit line it could be: the only trace a payment in the currency leaves on some closes.
 */
function statementTotalProofs(card: number, currency: string): Proof[] {
  const rows = db
    .prepare(
      `SELECT s.statement_date, s.period_from, -s.abono_minor AS amount_minor FROM cc_statements s
       WHERE s.account_id = ? AND s.currency = ? AND s.abono_minor < 0 AND s.period_from IS NOT NULL
         AND COALESCE(s.monto_pagado_anterior_minor, 0) = 0 AND s.source_kind IN ('statement_pdf', 'statement_json', 'statement_other')
         AND NOT EXISTS (SELECT 1 FROM cc_statement_lines l WHERE l.statement_id = s.id AND l.amount_minor < 0)`
    )
    .all(card, currency) as { statement_date: string; period_from: string; amount_minor: number }[];
  const out = new Map<string, Proof>();
  for (const r of rows) {
    const close = parseDdMmYyToIso(r.statement_date);
    const from = parseDdMmYyToIso(r.period_from);
    if (!close || !from) continue;
    out.set(`${close}|${r.amount_minor}`, { card_account_id: card, currency, amount_minor: r.amount_minor, kind: "statement_total", credited_on: close, fits: (d) => d >= from && d <= close });
  }
  return [...out.values()];
}

/** Whether another payment of the card, or a purchase of the currency in pesos, is or can be the one a total states. */
function explainedOtherwise(p: Proof): boolean {
  const paid = db
    .prepare(
      `SELECT occurred_on FROM movements WHERE to_account_id = ? AND flow_kind = ?
         AND ((currency = ? AND amount_minor = ?) OR (counter_currency = ? AND counter_amount_minor = ?))`
    )
    .all(p.card_account_id, FLOW_KIND_PAGO_TARJETA, p.currency, p.amount_minor, p.currency, p.amount_minor) as { occurred_on: string }[];
  return paid.some((m) => p.fits(m.occurred_on)) || divisasDebitCouldPay(p.currency, fromMinorIn(p.amount_minor, p.currency), p.fits);
}

/** Pairs every listed debit with the one card payment that proves it, and turns it into that payment (a dry run only says so). */
export function pairForeignCardPayments(opts: { dryRun: boolean }): ForeignCardPayment[] {
  const debits = listDebits();
  if (debits.length === 0) return [];
  const currencies = [...new Set(debits.map((d) => d.currency))];
  const payments = paymentProofs();
  const totals = listCreditCardMasterAccountIds()
    .flatMap((card) => currencies.flatMap((currency) => statementTotalProofs(card, currency)))
    // A total of a payment the card also dates is that payment, whoever made it.
    .filter((t) => !payments.some((p) => p.card_account_id === t.card_account_id && p.currency === t.currency && p.amount_minor === t.amount_minor && t.fits(p.credited_on)))
    .filter((t) => !explainedOtherwise(t));
  const proofs = [...payments, ...totals];
  const fits = (d: Debit, p: Proof) => p.currency === d.currency && p.amount_minor === d.amount_minor && p.fits(d.posted_on);
  const found = debits.map((d) => ({ d, mine: proofs.filter((p) => fits(d, p)) })).filter((x) => x.mine.length > 0);
  return movementWrite(() =>
    found.map(({ d, mine }): ForeignCardPayment => {
      const proof = mine[0]!;
      const at = { movement_id: d.movement_id, posted_on: d.posted_on };
      const rivals = debits.filter((o) => mine.some((p) => fits(o, p)));
      if (mine.length > 1 || rivals.length > 1) {
        return { ...at, card_account_id: null, proof: null, problem: `${rivals.length} debit(s) and ${mine.length} card payment(s) of its amount: which paid which is a person's to say` };
      }
      const conflict = cardPaymentDebitConflict(movementFlowId(d.movement_id));
      if (conflict) return { ...at, card_account_id: proof.card_account_id, proof: null, problem: conflict };
      if (!opts.dryRun) convert(d, proof);
      return { ...at, card_account_id: proof.card_account_id, proof: proof.kind, problem: null };
    })
  );
}

function convert(d: Debit, proof: Proof): void {
  const promoted = promoteSingleLegToTransfer(d.movement_id, {
    fromAccountId: d.account_id,
    toAccountId: proof.card_account_id,
    note: d.note,
    unitsDelta: null,
    occurredOn: null,
    flowKind: FLOW_KIND_PAGO_TARJETA,
  });
  if (!promoted) throw new Error(`movement ${d.movement_id}: no debit to turn into a card payment`);
  // A dated payment is found by its card's credit day (`cardCreditedOnSql`); the bank's day stays its posting.
  if (proof.kind === "payment") {
    redateMovementKeepingBankDay({ movementId: d.movement_id, accountId: d.account_id, occurredOn: proof.credited_on, bankPostedOn: d.posted_on });
  }
  db.prepare(
    `INSERT INTO foreign_card_payments (transfer_movement_id, card_account_id, currency, amount_minor, proof, credited_on) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(d.movement_id, proof.card_account_id, d.currency, d.amount_minor, proof.kind, proof.credited_on);
}

export function describeForeignCardPayments(payments: readonly ForeignCardPayment[]): string[] {
  return payments.map((p) =>
    p.problem == null
      ? `  debit of ${p.posted_on} (movement ${p.movement_id}) is a payment of card ${p.card_account_id} (${p.proof === "payment" ? "the card lists it" : "its statement's ABONO total"})`
      : `  debit of ${p.posted_on} (movement ${p.movement_id}) not paired with a card: ${p.problem}`
  );
}
