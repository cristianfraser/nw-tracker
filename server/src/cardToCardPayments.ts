/**
 * A card's facturado paid with purchases on another card, recorded once as money: one
 * `pago_tarjeta` transfer per part of its payment record (`ccFacturadoFinancingLinksDb.ts`, made
 * by the matcher in `ccFacturadoFinancingAuto.ts`), paying card master → paid card
 * master, in the PAID card's billing frame currency (`cardBillingCurrency`). A part is a one-shot
 * charge (`cc_facturado_payment_charges`, by flow: its line in that currency, on its day) or a plan
 * (`finances_facturado` flow links: its principal — the printed one for an interest plan, else its
 * total, the figure the matcher sums — on its purchase day; a plan is in its own card's frame). A
 * part in another currency than the paid card's frame throws (a cross-currency card→card transfer
 * is not a payment `streamDebtPaymentsForAccount` can price; docs/history/card-billing-frame-plan.md
 * decision 7).
 *
 * Derived state, rebuilt by {@link syncCardToCardPaymentTransfers}: a missing transfer is written,
 * one whose ends, amount or day changed is replaced, one whose record or part is gone is deleted.
 * Each transfer's row in `card_to_card_payments` names its part (migration 311); deleting a record
 * cascades its rows and their trigger deletes the transfers.
 *
 * The payment stays one flow through the sync, so it keeps the day the app first saw it (its place
 * in «Últimos movimientos») and whatever was filed on it. A part whose reference changed while the
 * transfer it states did not (a statement re-import replaced the plan or the charge's flow under a
 * new id) keeps its movement: only the row's `part_ref` moves — one transfer and one new part of
 * the same record, kind, ends, amount and day; two look-alikes are replaced as before. A replaced
 * transfer (a movement's flow is not rewritten on update, so it is written again) hands its flow's
 * arrival and assignments to the new one before it goes (`mergeFlowInto`). The transfer's note is
 * provenance and keeps the reference it was written with.
 *
 * What the transfer does to the readers, all by the existing `pago_tarjeta` rules: no deposit
 * event on either card (`accountDeposits.ts` skips card legs), not cash paid to a card in the flows
 * overview (only transfers out of a checking account are, `flowsOverviewCash.ts`), inert for the
 * cards' owed walks and derived flows (card balances never read movements), one internal «Pago
 * tarjeta» row on a page holding both cards. The paid card's PAGO it explains is not offered to the
 * checking payment mirror (`ccPaymentMirrors.ts`), so a same-pesos checking debit cannot pair with it.
 */
import { compareArrival, movementArrival, movementArrivesAs, oldestArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { minorAmountSql } from "./moneySql.js";
import { roundToCurrency } from "./displayUnits.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { db } from "./db.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { mergeFlowInto } from "./flows/flowIdentity.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { ccInstallmentInterestForAccount } from "./ccInstallmentInterest.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { FLOW_KIND_PAGO_TARJETA } from "./movementFlowType.js";
import { listCcFacturadoFinancingLinks } from "./ccFacturadoFinancingLinksDb.js";
import { planPurchaseKey } from "./ccExpenseCategories.js";
import { findLines, planRows, type CardPlanRow } from "./cards/purchases.js";
import { GENERATED_EVIDENCE } from "./flows/movementEvidence.js";
import { accountNameForId } from "./movementTransfer.js";

/** The note prefix of these transfers (human provenance; nothing reads it). */
export const CARD_TO_CARD_NOTE_PREFIX = "card-to-card:";

export type CardToCardPart = {
  financing_link_id: number;
  financed_billing_month: string;
  part_kind: "charge" | "plan";
  /** The charge's flow id, or the plan's `cc_installment_purchases.id`. */
  part_ref: number;
  from_account_id: number;
  to_account_id: number;
  /** In the paid card's frame, `currency`. */
  amount: number;
  currency: string;
  occurred_on: string;
};

export type CardToCardSyncResult = {
  /** Transfers kept as they are under a part's new reference. */
  rekeyed: { movement_id: number; part_kind: "charge" | "plan"; from_ref: number; to_ref: number }[];
  created: (CardToCardPart & { movement_id: number })[];
  updated: { before: CardToCardPart & { movement_id: number }; after: CardToCardPart & { movement_id: number } }[];
  deleted: (CardToCardPart & { movement_id: number })[];
  unchanged: number;
};

function partKey(p: { financing_link_id: number; part_kind: string; part_ref: number }): string {
  return `${p.financing_link_id}|${p.part_kind}|${p.part_ref}`;
}

/** Every part every facturado payment record states, as the transfer it should be. */
export function expectedCardToCardParts(): CardToCardPart[] {
  const masters = new Set(listCreditCardMasterAccountIds());
  const links = new Map(
    (
      db.prepare(`SELECT id, financed_account_id, financed_billing_month FROM cc_facturado_financing_links`).all() as {
        id: number;
        financed_account_id: number;
        financed_billing_month: string;
      }[]
    ).map((l) => [l.id, l])
  );
  const out: CardToCardPart[] = [];
  const frames = new Map<number, string>();
  const frameOf = (accountId: number): string => {
    let f = frames.get(accountId);
    if (f == null) frames.set(accountId, (f = cardBillingCurrency(accountId)));
    return f;
  };

  const charges = db
    .prepare(`SELECT financing_link_id, flow_id, account_id FROM cc_facturado_payment_charges ORDER BY rowid`)
    .all() as { financing_link_id: number; flow_id: number; account_id: number }[];
  for (const c of charges) {
    const link = links.get(c.financing_link_id)!;
    // A statement's line before a listing's copy, then by id.
    const lines = findLines({ flowId: c.flow_id, accountId: c.account_id, order: "line" }).sort(
      (a, b) => Number(a.source_kind === "listing_open") - Number(b.source_kind === "listing_open") || a.line_id - b.line_id
    );
    // The charge settled under another flow, or its line is gone: no part (the matcher drops the record).
    if (lines.length === 0) continue;
    const paidFrame = frameOf(link.financed_account_id);
    const line = lines.find((l) => l.currency === paidFrame && l.statement_currency === frameOf(l.account_id));
    if (!line) {
      throw new Error(
        `facturado payment ${c.financing_link_id}: charge flow ${c.flow_id} is a ${[...new Set(lines.map((l) => l.currency.toUpperCase()))].join("/")} charge — ` +
          `a card-to-card payment is in the paid card's frame currency (${paidFrame.toUpperCase()}) only`
      );
    }
    const iso = normalizeTransactionDateIso(line.transaction_date ?? line.posting_date);
    if (!iso) throw new Error(`facturado payment ${c.financing_link_id}: charge line ${line.line_id} has no readable date`);
    out.push({
      financing_link_id: c.financing_link_id,
      financed_billing_month: link.financed_billing_month,
      part_kind: "charge",
      part_ref: c.flow_id,
      from_account_id: c.account_id,
      to_account_id: link.financed_account_id,
      amount: Number(line.amount),
      currency: paidFrame,
      occurred_on: iso,
    });
  }

  // A record names its plans by purchase key (the key the matcher records and the projection
  // reads, `planPurchaseKey`): each plan has its own, identical purchases included (`#twin:<n>`).
  const linkPlans = listCcFacturadoFinancingLinks().flatMap((l) =>
    l.financing.map((f) => ({ financing_link_id: l.id, account_id: f.account_id, purchase_key: f.purchase_key }))
  );
  const accountsWithPlans = [...new Set(linkPlans.map((f) => f.account_id))];
  const plansByKey = new Map<string, CardPlanRow[]>();
  for (const p of planRows(accountsWithPlans)) {
    const iso = normalizeTransactionDateIso(p.purchase_date);
    if (!iso) continue;
    const key = planPurchaseKey(p.account_id, p);
    if (!key) continue;
    const k = `${p.account_id}|${key}`;
    plansByKey.set(k, [...(plansByKey.get(k) ?? []), p]);
  }
  const principalByAccount = new Map<number, Map<number, number>>();
  const principalOf = (accountId: number, planId: number): number | undefined => {
    let m = principalByAccount.get(accountId);
    if (!m) {
      m = new Map(ccInstallmentInterestForAccount(accountId).map((i) => [i.purchase_id, i.principal]));
      principalByAccount.set(accountId, m);
    }
    return m.get(planId);
  };
  const seenPlans = new Set<string>();
  for (const f of linkPlans) {
    const link = links.get(f.financing_link_id)!;
    // A plan gone (a statement replaced it under another key, a deletion): no part.
    for (const p of plansByKey.get(`${f.account_id}|${f.purchase_key}`) ?? []) {
      if (seenPlans.has(`${f.financing_link_id}|${p.id}`)) continue;
      seenPlans.add(`${f.financing_link_id}|${p.id}`);
      // A plan is in its card's frame: its row states it (`planRows` refuses any other).
      const planCurrency = p.currency;
      const paidFrame = frameOf(link.financed_account_id);
      if (planCurrency !== paidFrame) {
        throw new Error(
          `facturado payment ${f.financing_link_id}: plan ${p.id} is in ${planCurrency.toUpperCase()} — ` +
            `a card-to-card payment is in the paid card's frame currency (${paidFrame.toUpperCase()}) only`
        );
      }
      out.push({
        financing_link_id: f.financing_link_id,
        financed_billing_month: link.financed_billing_month,
        part_kind: "plan",
        part_ref: p.id,
        from_account_id: p.account_id,
        to_account_id: link.financed_account_id,
        amount: roundToCurrency(principalOf(p.account_id, p.id) ?? p.total_amount, planCurrency),
        currency: planCurrency,
        occurred_on: normalizeTransactionDateIso(p.purchase_date)!,
      });
    }
  }

  for (const p of out) {
    const where = `facturado payment ${p.financing_link_id} (${p.part_kind} ${p.part_ref})`;
    if (!masters.has(p.from_account_id)) throw new Error(`${where}: paying account ${p.from_account_id} is not a card master`);
    if (!masters.has(p.to_account_id)) throw new Error(`${where}: paid account ${p.to_account_id} is not a card master`);
    if (p.from_account_id === p.to_account_id) throw new Error(`${where}: a card cannot pay its own facturado`);
    if (!(p.amount > 0 && roundToCurrency(p.amount, p.currency) === p.amount)) {
      throw new Error(`${where}: amount ${p.amount} is not a positive ${p.currency.toUpperCase()} amount`);
    }
  }
  return out;
}

const selStored = db.prepare(
  `SELECT c.movement_id, c.financing_link_id, c.part_kind, c.part_ref,
          m.account_id, m.from_account_id, m.to_account_id, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.occurred_on, m.flow_kind,
          COALESCE(l.financed_billing_month, '') AS financed_billing_month
     FROM card_to_card_payments c
     JOIN movements m ON m.id = c.movement_id
     LEFT JOIN cc_facturado_financing_links l ON l.id = c.financing_link_id
    ORDER BY c.movement_id`
);
const insRow = db.prepare(
  `INSERT INTO card_to_card_payments (movement_id, financing_link_id, part_kind, part_ref) VALUES (?, ?, ?, ?)`
);
const setRowRef = db.prepare(`UPDATE card_to_card_payments SET part_kind = ?, part_ref = ? WHERE movement_id = ?`);
const selMovementFlow = db.prepare(`SELECT flow_id FROM movements WHERE id = ?`);

function movementFlow(movementId: number): number {
  const flow = (selMovementFlow.get(movementId) as { flow_id: number | null } | undefined)?.flow_id;
  if (flow == null) throw new Error(`card-to-card transfer ${movementId}: no flow`);
  return flow;
}

/**
 * What makes two parts the same transfer, whatever names them — a charge or the plan its purchase
 * became (a line converted to cuotas) states the same payment.
 */
function transferSignature(p: {
  financing_link_id: number;
  from_account_id: number;
  to_account_id: number;
  amount: number;
  currency: string;
  occurred_on: string;
}): string {
  return [p.financing_link_id, p.from_account_id, p.to_account_id, p.amount, p.currency, p.occurred_on].join("|");
}

type KnownPayment = { amount: number; arrival: FlowArrival };

/**
 * The arrival each new part takes from the payments of its record that go. No more parts than payments, or no more
 * money: all of it was on file, and each takes the oldest. Otherwise one part per payment, the nearest in amount, and
 * the parts left over are new.
 */
function arrivalsOfRestated(parts: readonly CardToCardPart[], known: readonly KnownPayment[]): Map<CardToCardPart, FlowArrival> {
  const total = (xs: readonly { amount: number }[]) => xs.reduce((sum, x) => sum + x.amount, 0);
  const oldest = oldestArrival(known.map((k) => k.arrival));
  if (oldest === null) return new Map();
  if (parts.length <= known.length || total(parts) <= total(known)) return new Map(parts.map((p) => [p, oldest]));
  const nearest = parts
    .flatMap((part) => known.map((k) => ({ part, k, away: Math.abs(part.amount - k.amount) })))
    .sort((a, b) => a.away - b.away || partKey(a.part).localeCompare(partKey(b.part)) || compareArrival(a.k.arrival, b.k.arrival));
  const taken = new Map<CardToCardPart, FlowArrival>();
  const used = new Set<KnownPayment>();
  for (const { part, k } of nearest) {
    if (taken.has(part) || used.has(k)) continue;
    taken.set(part, k.arrival);
    used.add(k);
  }
  return taken;
}

/** The same record, cards and currency: a payment whose amount or day moved (a statement re-dated it). */
function recordSignature(p: { financing_link_id: number; from_account_id: number; to_account_id: number; currency: string }): string {
  return [p.financing_link_id, p.from_account_id, p.to_account_id, p.currency].join("|");
}

function noteFor(p: CardToCardPart): string {
  return (
    `${CARD_TO_CARD_NOTE_PREFIX} facturado ${p.financed_billing_month} of ${accountNameForId(p.to_account_id)} ` +
    `paid by ${accountNameForId(p.from_account_id)} (${p.part_kind === "charge" ? "one-shot charge" : "cuota plan"})`
  );
}

/**
 * Brings the card-to-card transfers in line with the payment records. Idempotent; one transaction
 * (a savepoint inside an open one).
 */
export function syncCardToCardPaymentTransfers(): CardToCardSyncResult {
  return db.transaction((): CardToCardSyncResult => {
    const expected = new Map(expectedCardToCardParts().map((p) => [partKey(p), p]));
    const result: CardToCardSyncResult = { rekeyed: [], created: [], updated: [], deleted: [], unchanged: 0 };
    const writeMovement = (p: CardToCardPart): number =>
      insertMovement({
        fromAccountId: p.from_account_id,
        toAccountId: p.to_account_id,
        amount: p.amount,
        currency: p.currency,
        occurredOn: p.occurred_on,
        note: noteFor(p),
        flowKind: FLOW_KIND_PAGO_TARJETA,
        evidence: GENERATED_EVIDENCE,
      });
    const write = (p: CardToCardPart): number => {
      const id = writeMovement(p);
      insRow.run(id, p.financing_link_id, p.part_kind, p.part_ref);
      return id;
    };
    type Stored = {
      movement_id: number;
      financing_link_id: number;
      part_kind: "charge" | "plan";
      part_ref: number;
      account_id: number | null;
      from_account_id: number;
      to_account_id: number;
      amount: number;
      currency: string;
      counter_amount: number | null;
      occurred_on: string;
      flow_kind: string | null;
      financed_billing_month: string;
    };
    const gone: { stored: Stored; before: CardToCardPart & { movement_id: number } }[] = [];
    for (const s of selStored.all() as Stored[]) {
      const before = {
        movement_id: s.movement_id,
        financing_link_id: s.financing_link_id,
        financed_billing_month: s.financed_billing_month,
        part_kind: s.part_kind,
        part_ref: s.part_ref,
        from_account_id: s.from_account_id,
        to_account_id: s.to_account_id,
        amount: s.amount,
        currency: s.currency,
        occurred_on: s.occurred_on,
      };
      const want = expected.get(partKey(s));
      expected.delete(partKey(s));
      if (!want) {
        gone.push({ stored: s, before });
        continue;
      }
      const same =
        s.account_id == null &&
        s.from_account_id === want.from_account_id &&
        s.to_account_id === want.to_account_id &&
        s.currency === want.currency &&
        s.counter_amount == null &&
        s.flow_kind === FLOW_KIND_PAGO_TARJETA &&
        s.amount === want.amount &&
        s.occurred_on === want.occurred_on;
      if (same) {
        result.unchanged += 1;
        continue;
      }
      // Written again: the new transfer's flow takes the old one's arrival and assignments.
      // The old transfer goes before the new one takes its part (one row per part).
      const movementId = writeMovement(want);
      mergeFlowInto(movementFlow(s.movement_id), movementFlow(movementId), "from");
      deleteMovements([s.movement_id]);
      insRow.run(movementId, want.financing_link_id, want.part_kind, want.part_ref);
      result.updated.push({ before, after: { ...want, movement_id: movementId } });
    }
    // A stored transfer no part names any more, beside a new part that states the very same
    // transfer: the part's reference changed, the payment did not.
    const isPlainTransfer = (s: Stored): boolean =>
      s.account_id == null && s.counter_amount == null && s.flow_kind === FLOW_KIND_PAGO_TARJETA;
    const newBySignature = new Map<string, CardToCardPart[]>();
    for (const p of expected.values()) newBySignature.set(transferSignature(p), [...(newBySignature.get(transferSignature(p)) ?? []), p]);
    const goneBySignature = new Map<string, number>();
    for (const g of gone) goneBySignature.set(transferSignature(g.before), (goneBySignature.get(transferSignature(g.before)) ?? 0) + 1);
    const known = new Map<string, KnownPayment[]>();
    for (const g of gone) {
      const signature = transferSignature(g.before);
      const fresh = newBySignature.get(signature) ?? [];
      if (fresh.length === 1 && goneBySignature.get(signature) === 1 && isPlainTransfer(g.stored)) {
        const part = fresh[0]!;
        setRowRef.run(part.part_kind, part.part_ref, g.stored.movement_id);
        expected.delete(partKey(part));
        result.rekeyed.push({ movement_id: g.stored.movement_id, part_kind: part.part_kind, from_ref: g.before.part_ref, to_ref: part.part_ref });
        continue;
      }
      // One gone part and one new part of the same record, cards and currency, whose amount or day
      // moved: the payment is the same, stated again. The new transfer takes the old one's arrival
      // and assignments, as a transfer whose pesos or day changed does.
      const sameRecord = [...expected.values()].filter((p) => recordSignature(p) === recordSignature(g.before));
      const goneSameRecord = gone.filter((o) => recordSignature(o.before) === recordSignature(g.before));
      if (sameRecord.length === 1 && goneSameRecord.length === 1 && isPlainTransfer(g.stored)) {
        const want = sameRecord[0]!;
        const movementId = writeMovement(want);
        mergeFlowInto(movementFlow(g.stored.movement_id), movementFlow(movementId), "from");
        deleteMovements([g.stored.movement_id]);
        insRow.run(movementId, want.financing_link_id, want.part_kind, want.part_ref);
        expected.delete(partKey(want));
        result.updated.push({ before: g.before, after: { ...want, movement_id: movementId } });
        continue;
      }
      const record = recordSignature(g.before);
      known.set(record, [...(known.get(record) ?? []), { amount: g.before.amount, arrival: movementArrival(g.stored.movement_id) }]);
      deleteMovements([g.stored.movement_id]);
      result.deleted.push(g.before);
    }
    const fresh = [...expected.values()];
    const restated = new Map([...known].flatMap(([record, payments]) => [...arrivalsOfRestated(fresh.filter((p) => recordSignature(p) === record), payments)]));
    for (const p of fresh) {
      const id = write(p);
      movementArrivesAs(id, restated.get(p));
      result.created.push({ ...p, movement_id: id });
    }
    return result;
  })();
}

/**
 * The boot-time pass: a database migrated before the sync ran (migration 311 created the table
 * empty) or written to while a part changed without a card write gets its transfers here. Idempotent
 * and cheap (a no-op when in step); logs only what it changed.
 */
export function syncCardToCardPaymentTransfersAtBoot(): void {
  const r = syncCardToCardPaymentTransfers();
  if (r.created.length + r.updated.length + r.deleted.length + r.rekeyed.length === 0) return;
  console.log(
    `[card-to-card] boot sync: ${r.created.length} transfer(s) created, ${r.updated.length} updated, ${r.rekeyed.length} kept under a new part reference, ` +
      `${r.deleted.length} deleted, ${r.unchanged} unchanged`
  );
}
