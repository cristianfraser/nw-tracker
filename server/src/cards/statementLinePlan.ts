/**
 * The card statement-line planner (pure; the rule: `.claude/rules/cards.md` «A statement keeps the
 * rows on file»).
 *
 * Given a statement import — the statements' canonical lines, read by the loader into the columns
 * the import stores — and the card lines on file it can relate to, the planner says, before
 * anything is written, which row each document line ends on, as row outcomes:
 *
 *  - `keep`: a row on file and the document line that restates it (one-to-one), and why;
 *  - `fold`: a row on file that is the same charge as a kept row and folds into it;
 *  - `insert`: a document line no row on file is;
 *  - `remove`: a row on file the document supersedes with no counterpart, and why;
 *  - the card-only outcomes: a bucket line annulled (kept as an annulled purchase), moved to the open
 *    facturación, a plan-prepayment line kept, an annulment the statement settles;
 *  - `skip`: a document line that writes no row (a repeat of another, a plan's line);
 *  - `ambiguous`: what cannot be paired one to one.
 *
 * The steps, in order, each through the card's own matcher (`takeBatchDedupeKeys`, `findPlanAmong`,
 * `oneShotFuzzyMatchAmong`, `oneShotLinesSupersededAmong` / `supersededLinesLessPlanSources`,
 * `planBucketSettlement`, `planAnnulmentSettlements`, `planCcLineMoves` / `fanOutUniformGroupsGiven`):
 *
 *  1. a JSON close a PDF takes over gives up its lines; a statement the import replaces (replace keys)
 *     gives up its lines when the import reaches it;
 *  2. each document line in order: a repeat inside its statement, a dedupe-key hit on a line of the
 *     same close, a plan on file that is the one-shot line's purchase, a fuzzy duplicate of the same
 *     close (same day, pesos, merchant) — else written;
 *  3. the one-shot lines a plan (on file or the document's) supersedes go;
 *  3b. a payment the app planted that a statement bills is its line's row, or goes when only the header
 *     states it, whatever bucket holds it (`cardPaymentPairing.ts`, the rule a payment planted after its statement follows); one no
 *     document bills stays planted, in the open facturación, as it would be planted after them;
 *  4. each closed facturación settles its bucket (`planBucketSettlement`): a bucket line the
 *     statement bills (the same purchase, or under another shape: `statementLineRestatingBucketLine`; a
 *     credit by its signed amount, one to one) is its line's row, a cuota-tagged line goes to the one
 *     plan the documents bring of its principal near its day; the annulments settle;
 *     Twins of one day, amount and currency spelled two ways pair inside their group, by name, then
 *     in order; two that hold different things and that no name tells apart are ambiguous;
 *  5. what a replaced statement gave up pairs with its document lines (`planCcLineMoves`: the same
 *     parser row, then identity; a split re-parse fans out), then a source takeover pairs what is
 *     left of one close by the settle figures and the merchant's rendering, then a line whose amount
 *     changed pairs as the one line left of its close, day and merchant.
 *
 * Steps 4 and 5 join rows into groups (one charge); of a group's rows the earliest seen is the kept
 * one — the oldest arrival (`compareArrival`: a row with no stamp was on file before the stamps),
 * ties by the lower row id — and the others fold into it.
 *
 * Listing imports (paste, feed: the planted-charge absorber) are refused: they never replace a row.
 */
import { findPlanAmong, oneShotLinesSupersededAmong, type CardPlanForMatching } from "./purchases.js";
import { oneShotFuzzyMatchAmong, supersededLinesLessPlanSources } from "../ccCrossImportDedupe.js";
import { fuzzyDuplicateScanCovers } from "./fuzzyDuplicateScan.js";
import { merchantsMatchForCrossDedupe } from "./purchases.js";
import { merchantRenderingKey } from "./merchantRendering.js";
import { takeBatchDedupeKeys } from "./statementStorage.js";
import {
  linePurchaseIso,
  planBucketSettlement,
  type BucketSettlementPlan,
  sameBucketLineFigures,
  type SettledLine,
  type PlanPrepaymentLineRole,
  type StatementLineForMatching,
} from "../ccOpenWebPastePdfReconcile.js";
import { planAnnulmentSettlements, type AnnulmentForSettlement } from "../ccAnnulmentWriters.js";
import {
  ccLineIdentity,
  fanOutUniformGroupsGiven,
  merchantLettersAndDigits,
  planCcLineMoves,
  type CcLineMove,
  type CcLineRef,
} from "../flows/cardLineAdoption.js";
import { compareArrival, type FlowArrival } from "../flows/flowFirstSeen.js";
import { isPaymentLikeCreditMerchant, type PlantedPaymentRow } from "../ccPlantedPayments.js";
import { headersNoLineCarries, type CardHeaderPayment } from "./cardPaymentsOnFile.js";
import { pairCardPayments, type CardPaymentEvidence, type CardPaymentMade } from "./cardPaymentPairing.js";
import { isCardDebtTransferLine, isCardPaymentLine } from "../ccPaymentLines.js";
import type { CardLineKind } from "nw-tracker-contracts";
import { unannullableReason } from "./lineKinds.js";

// ── input ────────────────────────────────────────────────────────────────────────────────────────

/** A card line's columns as the matchers read them (stored shape: padded `dd/mm/yyyy` days). */
export type PlanLineColumns = SettledLine & {
  installment_flag: boolean;
  /** Its stored kind (`cc_statement_lines.kind`; a document line's own). */
  kind: CardLineKind;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  parser_row_id: string | null;
  /** The figure the plan matchers read (`listOneShotLinesForAccount`), in the line's `currency`: one-shot, positive, else null. */
  plan_match_amount: number | null;
};

/** A card line on file. */
export type PlanFileLine = PlanLineColumns & {
  statement_id: number;
  dedupe_key: string | null;
  cuota_purchase_kind: string | null;
  /** Its statement's close and currency (`<ISO close>\t<currency>`), for a source takeover. */
  statement_close: string;
  /** When its flow first reached the ledger (`flowArrival`). */
  arrival: FlowArrival;
  /** What its flow carries (`cardLineAssignmentSignature`), for the re-import fan-out; null when nothing. */
  assignment_signature: string | null;
  /** What is filed on it or linked to it (`cardLineFiledSignature`), read for a listing line with a twin; null when nothing. */
  filed_signature: string | null;
};

/** A statement as the account lists it once the import's headers are on file (`listCcStatementsForAccount` order). */
export type PlanStatement = {
  id: number;
  /** `cardStatementKey`: `card_group\tsource_pdf\tstatement_date`. */
  key: string;
  source_kind: string;
  currency: string;
  /** Its open-bucket month (`parseOpenWebPasteBucket`), else null. */
  bucket_billing_month: string | null;
};

/** A document line (one line of an incoming statement, in the order the import hands it). */
export type PlanDocLine = PlanLineColumns & {
  /** The keys the import computes for it before the batch suffix (`canonicalLineDedupeKeys`). */
  raw_dedupe_keys: string[];
  /** Its ISO day as the import reads it (`transaction_date ?? posting_date` of the canonical line). */
  date_iso: string | null;
};

/** An incoming statement: the row its header resolves to, and its lines. */
export type PlanDocStatement = {
  key: string;
  statement_id: number;
  /** A listing (`listing_open`): out of scope, refused. */
  listing: boolean;
  currency: string;
  /** Its close and currency (`<ISO close>\t<currency>`). */
  close: string;
  lines: PlanDocLine[];
};

/** A closed facturación the import settles, with its facts as the headers leave them. */
export type PlanClosedMonth = {
  billing_month: string;
  statement_currencies: string[];
  closed_period: { from: string; to: string } | null;
  next_start: string;
  /** The month's statements (statement source kind), in the account's order. */
  statement_ids: number[];
};

export type CardStatementLinePlanInput = {
  account_id: number;
  /** Every incoming header is on file as the import would write it (the loader read without a savepoint). */
  headers_on_file: boolean;
  /** Plans the document's loan chains add to the ledger (none on file has their fingerprint). */
  document_plans_new: number;
  /** The account's statements once the headers are written (order matters: the reconcile's). */
  statements: PlanStatement[];
  /** JSON closes a PDF takes over: deleted, lines and all, before any line is written. */
  json_superseded_statement_ids: number[];
  /**
   * Incoming statements whose lines on file the import replaces (replace keys): each statement's
   * lines go when the import reaches it, just before its own lines are written.
   */
  replaced_statement_ids: number[];
  /** Every card line of the account, by id. */
  file_lines: PlanFileLine[];
  /**
   * Bucket lines the bucket repair moves: line id → the bucket statement it lands in (an id of
   * `statements`, or a new bucket's negative id), the bucket of the line's own currency.
   */
  bucket_repair_moves: { line_id: number; to_statement_id: number; to_billing_month: string; to_currency: string }[];
  incoming: PlanDocStatement[];
  /** The plans before the write (`listPlansForLineMatching`) and after the ledger merge (with the document's). */
  plans_before: CardPlanForMatching[];
  plans_after: CardPlanForMatching[];
  /** Plan id → the line it was converted from. */
  plan_source_lines: [number, number][];
  closed_months: PlanClosedMonth[];
  /** The months closed before this import: their annulled purchases were settled then. */
  months_closed_before: string[];
  /** The open facturación once the headers are written (bucket moves). */
  open_billing_month: string | null;
  annulments: (AnnulmentForSettlement & { arrival: FlowArrival })[];
  planted_payments: PlantedPaymentRow[];
  /** The card's payments on file of the planted ones' money, those included. */
  card_payments: (CardPaymentMade & { settled: boolean; planted_line_id: number | null })[];
  /** The header payments once the headers are written, those a line of their statement carries included. */
  header_payments: CardHeaderPayment[];
  prepayment_roles: [number, PlanPrepaymentLineRole][];
  /** Peso refunds of prepaid plans whose credit is not on file yet (`cc_plan_prepayments.credit_line_id` null). */
  pending_prepayment_credits: number[];
  /** The card's listings state no close (`planBucketSettlement`'s `renamesUnproved`). */
  renames_unproved: boolean;
};

// ── output ───────────────────────────────────────────────────────────────────────────────────────

/** A document line: its statement and position in the lines the import hands for it. */
export type DocLineRef = { statement_key: string; index: number };

/** A row on file a document line can restate: a card line, or an annulled purchase (its flow). */
export type FileRowRef = { kind: "line"; id: number } | { kind: "annulled_purchase"; id: number };

export type KeepReason =
  | "dedupe_key"
  | "fuzzy_duplicate"
  | "same_purchase"
  | "planted_payment"
  | "plan_prepayment"
  | "another_shape"
  | "reimport_parser_row"
  | "reimport_identity"
  | "reimport_fan_out"
  /** One of several stored copies of an identity the re-imported document prints once. */
  | "reimport_copy"
  /** The same close from another source (a JSON close its PDF takes over), paired by the settle figures. */
  | "source_takeover"
  /** A re-imported statement's line whose amount changed, the one line left of its close, day and merchant. */
  | "reimport_changed"
  | "annulment_billed";

export type CardPlanKeep = {
  row: FileRowRef;
  doc: DocLineRef;
  why: KeepReason;
};

export type CardPlanFold = {
  row: FileRowRef;
  into: FileRowRef;
  /** The document line that restates `into`; null for a removed copy folding into a line that stays. */
  doc: DocLineRef | null;
  why: KeepReason | "survivor_copy";
};

export type CardPlanInsert = {
  doc: DocLineRef;
  /** A statement's cuota line gets no arrival stamp; any other line arrives now. */
  arrival: "stamp" | "none";
  /** A new line beside kept lines of its identity: it copies their category and big group. */
  copies_classification_from: number | null;
};

export type RemoveReason =
  | "replaced_statement_line_gone"
  | "superseded_by_plan"
  | "settled_by_statement"
  | "not_annullable"
  | "payment_not_on_statement"
  /** A planted payment a statement states only in its header: no line of its own, as when the statement came first. */
  | "payment_in_statement_header"
  | "covered_by_plan"
  | "another_shape";

export type CardPlanRemove = {
  row: FileRowRef & { kind: "line" };
  why: RemoveReason;
  plan_id?: number;
  /**
   * `covered_by_plan` by a plan the documents bring (a cuota-tagged bucket line): the plan's facts,
   * since its id is only known once the ledger merge writes it.
   */
  plan_facts?: Pick<CardPlanForMatching, "purchase_date" | "total_amount" | "currency" | "cuotas_totales" | "merchant" | "twin_index">;
  /**
   * Why a pairing that could have kept the row's flow did not: its re-import identity group has
   * another count of document lines (`counts_differ`), or a second-chance pairing found several
   * candidates (`several_candidates`). Absent when nothing was a candidate.
   */
  ambiguity?: "counts_differ" | "several_candidates";
};

export type CardPlanSkip = {
  doc: DocLineRef;
  why: "repeat_in_statement" | "dedupe_key" | "fuzzy_duplicate" | "plan_on_file" | "superseded_by_plan";
  /** The document line it repeats (a dedupe or fuzzy hit on a line this import writes). */
  same_as?: DocLineRef;
  /** The row on file it repeats when that row goes in this import (a plan supersedes it). */
  same_as_row?: number;
  plan_id?: number;
};

export type CardStatementLinePlan = {
  keep: CardPlanKeep[];
  fold: CardPlanFold[];
  insert: CardPlanInsert[];
  remove: CardPlanRemove[];
  skip: CardPlanSkip[];
  annul: { line_id: number; billing_month: string; annulled_on: string }[];
  move_to_open: { line_id: number; billing_month: string }[];
  kept_plan_prepayment: number[];
  /** Annulments a statement credit refunds: one on file, or the one this import writes for a bucket line. */
  annulments_credited: {
    annulled_purchase_id: number | null;
    bucket_line_id: number | null;
    doc: DocLineRef | null;
    /** The credit line's day (the annulment's new `annulled_on`). */
    credit_iso: string;
  }[];
  ambiguous: { what: string; rows: FileRowRef[]; docs: DocLineRef[] }[];
};

// ── the planner ──────────────────────────────────────────────────────────────────────────────────

type Token = string;
const lineToken = (id: number): Token => `L${id}`;
const docToken = (id: number): Token => `D${id}`;
const annulToken = (id: number): Token => `A${id}`;

/** Flow groups: each token's group is the flow it ends on; a union keeps the survivor's flow. */
class FlowGroups {
  private parent = new Map<Token, Token>();
  find(t: Token): Token {
    let p = this.parent.get(t);
    if (p == null) return t;
    const root = this.find(p);
    this.parent.set(t, root);
    return root;
  }
  /** `arriving`'s flow folds into `survivor`'s. */
  fold(arriving: Token, survivor: Token): void {
    const a = this.find(arriving);
    const s = this.find(survivor);
    if (a !== s) this.parent.set(a, s);
  }
}

type LiveLine = PlanLineColumns & {
  /** File id, or a virtual id above every file id for a written document line (in document order). */
  id: number;
  statement_id: number;
  /** Its statement's close and currency. */
  close: string;
  dedupe_key: string | null;
  listing: boolean;
  doc: DocLineRef | null;
  cuota_purchase_kind: string | null;
};

const refOf = (doc: DocLineRef): string => `${doc.statement_key}#${doc.index}`;

function lineOrder(a: { transaction_date: string | null; id: number }, b: { transaction_date: string | null; id: number }): number {
  // `ORDER BY transaction_date, id`: SQLite sorts NULL first, then text.
  const ta = a.transaction_date;
  const tb = b.transaction_date;
  if (ta !== tb) {
    if (ta == null) return -1;
    if (tb == null) return 1;
    return ta < tb ? -1 : 1;
  }
  return a.id - b.id;
}

/** Plans the import of `input.incoming` (see the module doc). Throws on a listing import. */
export function planCardStatementLines(input: CardStatementLinePlanInput): CardStatementLinePlan {
  for (const st of input.incoming) {
    if (st.listing) throw new Error(`statement-line planner: ${st.key} is a listing; only statement imports are planned`);
  }
  const statementById = new Map(input.statements.map((s) => [s.id, s]));
  const listingStatement = (id: number): boolean => {
    const st = statementById.get(id);
    return st != null && (st.source_kind === "listing_open");
  };
  const fileById = new Map(input.file_lines.map((l) => [l.id, l]));
  const jsonSuperseded = new Set(input.json_superseded_statement_ids);
  const replacedPending = new Set(input.replaced_statement_ids);

  const live = new Map<number, LiveLine>();
  const vanished = new Set<number>();
  const removeWhy = new Map<number, { why: RemoveReason; plan_id?: number }>();
  for (const l of input.file_lines) {
    if (jsonSuperseded.has(l.statement_id)) {
      vanished.add(l.id);
      removeWhy.set(l.id, { why: "replaced_statement_line_gone" });
      continue;
    }
    live.set(l.id, { ...l, close: l.statement_close, listing: listingStatement(l.statement_id), doc: null });
  }
  /** Written document lines get virtual ids above every row on file, in document order. */
  let nextVirtualId = Math.max(0, ...input.file_lines.map((l) => l.id)) + 1;
  const docOfVirtual = new Map<number, DocLineRef>();
  const virtualOfDoc = new Map<string, number>();
  const plan: CardStatementLinePlan = {
    keep: [],
    fold: [],
    insert: [],
    remove: [],
    skip: [],
    annul: [],
    move_to_open: [],
    kept_plan_prepayment: [],
    annulments_credited: [],
    ambiguous: [],
  };
  const skips = new Map<string, CardPlanSkip & { same_as_row?: number }>();
  /** Document lines a dedupe or fuzzy hit pairs with a row on file. */
  const skipKeeps: { row: number; doc: DocLineRef; why: "dedupe_key" | "fuzzy_duplicate" }[] = [];
  const inserted: DocLineRef[] = [];

  // 2. Each document line, in the import's order.
  for (const st of input.incoming) {
    // A statement it replaces loses its lines on file when the import reaches it.
    if (replacedPending.delete(st.statement_id)) {
      for (const l of [...live.values()]) {
        if (l.doc || l.statement_id !== st.statement_id) continue;
        live.delete(l.id);
        vanished.add(l.id);
        removeWhy.set(l.id, { why: "replaced_statement_line_gone" });
      }
    }
    const seen = new Set<string>();
    const writtenHere = new Set<number>();
    st.lines.forEach((line, index) => {
      const doc: DocLineRef = { statement_key: st.key, index };
      const keys = takeBatchDedupeKeys(seen, line.raw_dedupe_keys);
      if (keys === "repeat") {
        skips.set(refOf(doc), { doc, why: "repeat_in_statement" });
        return;
      }
      // In id order: the import's `LIMIT 1` reads the lowest id. Only the lines of this close: the same shop,
      // day and amount billed at another one is another charge (each printed total counts its own).
      const onFile = [...live.values()].filter((l) => !l.listing && l.close === st.close).sort((a, b) => a.id - b.id);
      if (keys.length > 0) {
        let hit: LiveLine | undefined;
        for (const k of keys) {
          hit = onFile.find((l) => l.dedupe_key === k);
          if (hit) break;
        }
        if (hit) {
          skipHit(doc, "dedupe_key", hit);
          return;
        }
      }
      const iso = line.date_iso;
      // A plan on file in the line's currency (a plan is a contract in its statement's currency).
      if (!line.installment_flag && line.plan_match_amount != null) {
        const planOnFile = findPlanAmong(input.plans_before, line.merchant, iso, line.plan_match_amount, line.currency);
        if (planOnFile) {
          skips.set(refOf(doc), { doc, why: "plan_on_file", plan_id: planOnFile.id });
          return;
        }
      }
      if (!line.installment_flag && fuzzyDuplicateScanCovers(line.currency) && line.amount != null && line.amount > 0) {
        const twin = keys.some((k) => k.includes("#dup"));
        if (!twin && iso) {
          const candidates = onFile
            .filter((l) => !l.installment_flag && l.currency === line.currency && l.amount === line.amount)
            .sort((a, b) => a.id - b.id);
          const fuzzy = oneShotFuzzyMatchAmong(candidates, line.merchant, iso, writtenHere);
          if (fuzzy) {
            skipHit(doc, "fuzzy_duplicate", fuzzy);
            return;
          }
        }
      }
      const id = nextVirtualId++;
      live.set(id, {
        ...line,
        id,
        statement_id: st.statement_id,
        close: st.close,
        dedupe_key: keys[keys.length - 1] ?? null,
        listing: false,
        doc,
        cuota_purchase_kind: null,
      });
      writtenHere.add(id);
      docOfVirtual.set(id, doc);
      virtualOfDoc.set(refOf(doc), id);
      inserted.push(doc);
    });
  }

  function skipHit(doc: DocLineRef, why: "dedupe_key" | "fuzzy_duplicate", hit: LiveLine): void {
    if (hit.doc) {
      skips.set(refOf(doc), { doc, why, same_as: hit.doc });
    } else {
      skips.set(refOf(doc), { doc, why, same_as_row: hit.id });
      skipKeeps.push({ row: hit.id, doc, why });
    }
  }

  // 3. One-shot lines a plan supersedes.
  const oneShots = [...live.values()]
    .filter((l) => !l.installment_flag && l.plan_match_amount != null && l.plan_match_amount > 0)
    .sort((a, b) => a.id - b.id)
    .map((l) => ({
      statement_line_id: l.id,
      merchant: l.merchant,
      purchase_date_iso: linePurchaseIso(l),
      amount: l.plan_match_amount!,
      currency: l.currency,
    }));
  const superseded = supersededLinesLessPlanSources(
    oneShotLinesSupersededAmong(oneShots, input.plans_after),
    new Map(input.plan_source_lines)
  );
  for (const [lineId, p] of superseded) {
    const l = live.get(lineId)!;
    live.delete(lineId);
    if (l.doc) {
      skips.set(refOf(l.doc), { doc: l.doc, why: "superseded_by_plan", plan_id: p.id });
      inserted.splice(inserted.findIndex((d) => refOf(d) === refOf(l.doc!)), 1);
      docOfVirtual.delete(lineId);
      virtualOfDoc.delete(refOf(l.doc));
    } else {
      vanished.add(lineId);
      removeWhy.set(lineId, { why: "superseded_by_plan", plan_id: p.id });
    }
  }

  // The bucket repair: misplaced bucket lines move to the bucket of their cycle.
  const bucketStatements = new Map<number, { billingMonth: string; currency: string; sourceKind: string }>();
  for (const st of input.statements) {
    if (st.bucket_billing_month) {
      bucketStatements.set(st.id, { billingMonth: st.bucket_billing_month, currency: st.currency, sourceKind: st.source_kind });
    }
  }
  const movedLines = new Map<number, string>();
  for (const m of input.bucket_repair_moves) {
    const l = live.get(m.line_id);
    if (!l) continue;
    l.statement_id = m.to_statement_id;
    movedLines.set(m.line_id, m.to_billing_month);
    if (!bucketStatements.has(m.to_statement_id)) {
      bucketStatements.set(m.to_statement_id, { billingMonth: m.to_billing_month, currency: m.to_currency, sourceKind: "listing_open" });
    }
  }

  const groups = new FlowGroups();
  /** A line as it stands now: a written document line, else a line on file. */
  const tokenOf = (id: number): Token => (live.get(id)?.doc ? docToken(id) : lineToken(id));
  const restated: { from: number; to: number }[] = [];
  const settledFrom = new Map<number, { to: number; by: string }>();
  const annulledNew: { line: LiveLine; billing_month: string; annulled_on: string; vid: number }[] = [];
  const annulments: (AnnulmentForSettlement & { arrival: FlowArrival; token: Token })[] = input.annulments.map((a) => ({
    ...a,
    token: annulToken(a.id),
  }));
  let nextAnnulmentId = Math.max(0, ...input.annulments.map((a) => a.id)) + 1;
  const planted = new Map(input.planted_payments.map((p) => [p.line_id, p]));
  const prepaymentRoles = new Map(input.prepayment_roles);
  const keptPrepayment = new Set<number>();
  const credited: CardStatementLinePlan["annulments_credited"] = [];
  const billedAnnulments = new Map<number, number>();
  let openBucketId = -1_000_000;
  // The plans the documents bring that no line has taken: a cuota-tagged bucket line's second chance.
  const planIdsBefore = new Set(input.plans_before.map((p) => p.id));
  const plansTaken = new Set([...superseded].map(([, p]) => p.id));
  const taggedPlan = new Map<number, CardPlanForMatching>();
  const severalCandidates = new Set<number>();
  const undecidedTwins: { fromLineIds: number[]; toLineIds: number[] }[] = [];
  const settleMonth = (month: (typeof input.closed_months)[number], unbilledPayments: ReadonlySet<number>): BucketSettlementPlan => {
    const statementLines: StatementLineForMatching<LiveLine>[] = [];
    for (const sid of month.statement_ids) {
      const st = statementById.get(sid)!;
      const lines = [...live.values()].filter((l) => l.statement_id === sid && !l.installment_flag).sort(lineOrder);
      for (const line of lines) statementLines.push({ line, currency: st.currency });
    }
    const buckets = [...bucketStatements.entries()]
      .map(([id, b]) => ({ id, ...b, order: input.statements.findIndex((s) => s.id === id) }))
      .sort((a, b) => a.billingMonth.localeCompare(b.billingMonth) || a.order - b.order)
      .map((b) => ({
        billingMonth: b.billingMonth,
        currency: b.currency,
        sourceKind: b.sourceKind,
        lines: [...live.values()].filter((l) => l.statement_id === b.id).sort(lineOrder),
      }));
    return planBucketSettlement<LiveLine>({
      billingMonth: month.billing_month,
      statementCurrencies: new Set(month.statement_currencies),
      closedPeriod: month.closed_period,
      nextStart: month.next_start,
      statementLines,
      buckets,
      planted,
      unbilledPayments,
      prepaymentRoles,
      cuotaPurchaseKind: (id) => live.get(id)?.cuota_purchase_kind ?? null,
      filedSignature: (id) => fileById.get(id)?.filed_signature ?? null,
      planCoversOneShot: (merchant, iso, amount, currency) => findPlanAmong(input.plans_after, merchant, iso, amount, currency) != null,
      documentPlans: input.plans_after.filter((p) => !planIdsBefore.has(p.id) && !plansTaken.has(p.id)),
      lineKind: (id) => {
        const l = live.get(id);
        if (!l) throw new Error(`statement-line planner: line ${id} is not on the ledger the settlement reads`);
        return l.kind;
      },
      pendingPrepaymentCredits: input.pending_prepayment_credits,
      renamesUnproved: input.renames_unproved,
    });
  };

  // 3b. The planted payments the statements bill, on a line or only in the header.
  const inHeader = new Set<number>();
  /** The planted payments no document bills. */
  const unbilled = new Set<number>();
  if (input.planted_payments.length > 0) {
    const plantedIds = new Set(input.planted_payments.map((p) => p.line_id));
    const prepaymentLines = new Set(input.prepayment_roles.map(([id]) => id));
    // A listed line its close takes or drops is no second document of the payment the statement prints.
    const closing = new Set(input.closed_months.flatMap((m) => settleMonth(m, plantedIds).toDelete));
    const paymentLines = [...live.values()].filter(
      (l) => !closing.has(l.id) && !plantedIds.has(l.id) && !prepaymentLines.has(l.id) && !l.installment_flag && l.amount != null && l.amount < 0 && isPaymentLikeCreditMerchant(l.merchant)
    );
    const listed = paymentLines.flatMap((l): CardPaymentEvidence[] => {
      const date = linePurchaseIso(l);
      return date == null ? [] : [{ kind: l.listing ? "listing_line" : "statement_line", line_id: l.id, statement_id: l.statement_id, currency: l.currency, amount: -l.amount!, date }];
    });
    const evidence = [...listed, ...headersNoLineCarries(input.header_payments, listed)];
    const pairing = pairCardPayments(input.card_payments, evidence);
    for (const p of input.card_payments) {
      const id = p.planted_line_id;
      if (id == null || !live.has(id)) continue;
      if (pairing.left.has(p)) unbilled.add(id);
      const by = pairing.held.get(p);
      // One the bank listed is that line's, by the listing merge.
      if (by == null || by.kind === "listing_line") continue;
      live.delete(id);
      vanished.add(id);
      movedLines.delete(id);
      if (by.line_id == null) {
        inHeader.add(id);
        removeWhy.set(id, { why: "payment_in_statement_header" });
      } else {
        settledFrom.set(id, { to: by.line_id, by: "planted_payment" });
        groups.fold(tokenOf(by.line_id), lineToken(id));
        removeWhy.set(id, { why: "settled_by_statement" });
      }
    }
  }

  /** The lines of a statement sent again that were on file as they are. */
  const onFileBefore = new Set<number>();
  const asPrinted = (l: PlanLineColumns & { close: string }): string => [l.close, l.currency, linePurchaseIso(l), l.amount, l.merchant].join("|");
  const gaveUp = [...vanished].map((id) => fileById.get(id)!).filter((l) => !listingStatement(l.statement_id)).map((l) => asPrinted({ ...l, close: l.statement_close }));
  for (const l of live.values()) {
    const at = l.doc == null || l.listing ? -1 : gaveUp.indexOf(asPrinted(l));
    if (at < 0) continue;
    gaveUp.splice(at, 1);
    onFileBefore.add(l.id);
  }
  // 4. Each closed facturación settles its bucket.
  for (const month of input.closed_months) {
    const settlement = settleMonth(month, unbilled);
    for (const t of settlement.taggedOntoPlan) {
      const p = input.plans_after.find((x) => x.id === t.planId)!;
      taggedPlan.set(t.fromLineId, p);
      plansTaken.add(p.id);
    }
    for (const id of settlement.severalCandidates) severalCandidates.add(id);
    undecidedTwins.push(...settlement.undecidedTwins);
    for (const s of settlement.settledBy) {
      settledFrom.set(s.fromLineId, { to: s.toLineId, by: s.by });
      // The statement line's flow folds into the bucket line's (`applyCardLinePlan`'s fold).
      groups.fold(tokenOf(s.toLineId), lineToken(s.fromLineId));
    }
    for (const r of settlement.restatedBy) restated.push({ from: r.fromLineId, to: r.toLineId });
    for (const a of settlement.toAnnul) {
      const line = live.get(a.id)!;
      const vid = nextAnnulmentId++;
      annulledNew.push({ line, billing_month: month.billing_month, annulled_on: a.annulledOn, vid });
      annulments.push({
        id: vid,
        currency: line.currency,
        amount: line.amount!,
        merchant: String(line.merchant ?? "").trim(),
        purchase_date: a.iso,
        bank_credit: 0,
        flow_id: line.id,
        purchase_key: "",
        arrival: fileById.get(line.id)!.arrival,
        // The annulled purchase keeps the line's flow.
        token: lineToken(line.id),
      });
    }
    for (const id of settlement.toDelete) {
      live.delete(id);
      vanished.add(id);
      movedLines.delete(id);
      if (!removeWhy.has(id)) removeWhy.set(id, { why: "settled_by_statement" });
    }
    for (const id of settlement.toMove) {
      const l = live.get(id)!;
      if (!input.open_billing_month) throw new Error(`statement-line planner: no open facturación to move line ${id} into`);
      // The open month's bucket of the line's own currency (a new one per currency this close opens).
      const target = [...bucketStatements.entries()].find(
        ([, b]) => b.billingMonth === input.open_billing_month && b.currency === l.currency
      )?.[0];
      const to = target ?? openBucketId--;
      if (target == null) {
        bucketStatements.set(to, { billingMonth: input.open_billing_month, currency: l.currency, sourceKind: "listing_open" });
      }
      l.statement_id = to;
      movedLines.set(id, input.open_billing_month);
    }
    for (const id of settlement.keptPrepaymentLines) keptPrepayment.add(id);
    // The annulments, the ones this close writes included, in the card's order (purchase day, id).
    const ordered = [...annulments].sort((a, b) => a.purchase_date.localeCompare(b.purchase_date) || a.id - b.id);
    for (const d of planAnnulmentSettlements(ordered, settlement.matchable, new Set(), input.months_closed_before.includes(month.billing_month) ? onFileBefore : new Set())) {
      const a = d.annulment as (typeof annulments)[number];
      if (d.outcome === "billed") {
        // The statement line's flow folds into the annulment's (`planAnnulmentSettlements`).
        if (a.flow_id != null) groups.fold(tokenOf(d.statement_line_id), a.token);
        billedAnnulments.set(a.id, d.statement_line_id);
        annulments.splice(annulments.indexOf(a), 1);
      } else {
        a.bank_credit = 1;
        const fresh = annulledNew.find((n) => n.vid === a.id);
        credited.push({
          annulled_purchase_id: fresh ? null : a.id,
          bucket_line_id: fresh ? fresh.line.id : null,
          doc: docOfVirtual.get(d.statement_line_id) ?? null,
          credit_iso: d.credit_iso,
        });
      }
    }
  }

  // 5. What a replaced statement gave up, against its document lines.
  const ref = (l: PlanLineColumns & { id: number; statement_id: number }): CcLineRef => {
    const st = statementById.get(l.statement_id);
    const parserRowId = String(l.parser_row_id ?? "").trim();
    return {
      lineId: l.id,
      accountId: input.account_id,
      merchant: l.merchant,
      parserRowId: parserRowId && !parserRowId.startsWith("synthetic:") ? parserRowId : null,
      installment: l.installment_flag,
      identity: ccLineIdentity({
        account_id: input.account_id,
        currency: st?.currency ?? l.currency,
        transaction_date: l.transaction_date,
        posting_date: l.posting_date,
        merchant: l.merchant,
        amount: l.amount,
        line_currency: l.currency,
        installment_flag: l.installment_flag ? 1 : 0,
        nro_cuota_current: l.nro_cuota_current,
        nro_cuota_total: l.nro_cuota_total,
      }),
    };
  };
  // A payment its header holds is explained: no document line is it.
  const vanishedRefs = [...vanished].filter((id) => !inHeader.has(id)).sort((a, b) => a - b).map((id) => ref(fileById.get(id)!));
  const appearedRefs = [...live.values()].filter((l) => l.doc).map(ref);
  const survivorRefs = [...live.values()].filter((l) => !l.doc).map(ref);
  // A bucket line step 4 gave to a document line is decided: its identity pairs with nothing else.
  const decided = new Map(
    [...restated.map((r) => [r.from, r.to] as const), ...[...settledFrom].map(([from, s]) => [from, s.to] as const)].filter(([, to]) =>
      docOfVirtual.has(to)
    )
  );
  const moves = planCcLineMoves(vanishedRefs, appearedRefs, survivorRefs, decided);
  const signature = (r: CcLineRef): string | null => fileById.get(r.lineId)?.assignment_signature ?? null;
  // A payment, a divisas abono or a debt transfer line moves debt and may be paired with a bank
  // debit: its copies are never folded into one another (they keep the outcome they had: removed,
  // reported, or refused by the payment-pairing guard).
  const movesDebt = (id: number): boolean => {
    const l = fileById.get(id);
    return l != null && (isCardPaymentLine(l) || isCardDebtTransferLine(l));
  };
  // Several stored copies of one purchase and ONE document line of its identity: every copy is that
  // line (the earliest seen kept and restated, the others folding into it; what the copies' flows
  // hold apart is reported by the apply). Only a group with several document lines on a count of
  // its own is left to the fan-out or unpaired: pairing it would guess.
  const singleDocGroups = moves.ambiguousGroups.filter(
    (g) => g.news.length === 1 && g.olds.length > 1 && !g.news[0]!.installment && !g.olds.some((o) => movesDebt(o.lineId))
  );
  const fan = fanOutUniformGroupsGiven(
    moves.ambiguousGroups.filter((g) => !singleDocGroups.includes(g)),
    signature
  );
  /** Copies of one stored line folding into its one document line's row. */
  const copyFolds = new Set<number>();
  for (const g of singleDocGroups) {
    for (const from of g.olds) {
      fan.moves.push({ from, to: g.news[0]!, by: "identity" });
      fan.fannedOut.add(from.lineId);
      copyFolds.add(from.lineId);
    }
  }
  const adoptions: CcLineMove[] = [...moves.moves, ...fan.moves].filter((m) => !m.copy && !m.from.installment && !m.to.installment);
  // A statement's cuota line that comes back under its parser row is the same line (its flow is its
  // plan's, so only the parser row pairs it).
  const cuotaKeeps = [...moves.moves, ...fan.moves].filter((m) => !m.copy && m.from.installment && m.to.installment && m.by === "parser_row_id");
  const adoptedBy = new Map<number, CcLineMove["by"] | "copy">();
  /** A row already in another document line's group (a bucket line it settled): a copy fold leaves it there. */
  const inAnotherDocumentGroup = (fromId: number, docVid: number): boolean => {
    const root = groups.find(lineToken(fromId));
    if (root === groups.find(docToken(docVid))) return false;
    return [...docOfVirtual.keys()].some((v) => groups.find(docToken(v)) === root);
  };
  for (const m of adoptions) {
    const toDocument = live.get(m.to.lineId)?.doc != null;
    if (m.by === "survivor" && toDocument) {
      // A removed copy of a document line that came back under its parser row: it joins that line's
      // group, so it folds into the row the line ends on (the row restated for it), never into the
      // line's planning id.
      if (movesDebt(m.from.lineId) || inAnotherDocumentGroup(m.from.lineId, m.to.lineId)) continue;
      groups.fold(lineToken(m.from.lineId), docToken(m.to.lineId));
      adoptedBy.set(m.from.lineId, "copy");
      continue;
    }
    if (copyFolds.has(m.from.lineId)) {
      if (inAnotherDocumentGroup(m.from.lineId, m.to.lineId)) continue;
      groups.fold(docToken(m.to.lineId), lineToken(m.from.lineId));
      adoptedBy.set(m.from.lineId, "copy");
      continue;
    }
    if (m.by === "survivor") {
      // A removed duplicate copy: its flow folds into the copy that stayed.
      groups.fold(lineToken(m.from.lineId), lineToken(m.to.lineId));
    } else {
      groups.fold(docToken(m.to.lineId), lineToken(m.from.lineId));
    }
    adoptedBy.set(m.from.lineId, m.by);
  }
  for (const r of moves.ambiguous.filter((r) => !fan.fannedOut.has(r.lineId))) {
    plan.ambiguous.push({ what: "re-import identity group whose counts differ (left unpaired)", rows: [{ kind: "line", id: r.lineId }], docs: [] });
  }
  // A new line beside kept lines of its identity copies their classification: a kept line is the row
  // on file its document line restates (paired by parser row), read for what its flow carries.
  const fileLineOf = new Map(moves.moves.filter((m) => m.by === "parser_row_id").map((m) => [m.to.lineId, m.from]));
  const copiesFrom = new Map<number, number>();
  for (const { survivors, news } of moves.besideSurvivors) {
    const kept = survivors.map((r) => fileLineOf.get(r.lineId) ?? r);
    const sigs = kept.map(signature);
    if (sigs[0] == null || sigs.some((x) => x !== sigs[0])) continue;
    for (const n of news) copiesFrom.set(n.lineId, kept[0]!.lineId);
  }

  for (const m of cuotaKeeps) {
    groups.fold(docToken(m.to.lineId), lineToken(m.from.lineId));
    adoptedBy.set(m.from.lineId, "parser_row_id");
  }
  // A bucket line a statement line carries under another shape is that line's row.
  for (const r of restated) groups.fold(tokenOf(r.to), lineToken(r.from));
  // A source takeover of the same close (a JSON close its PDF takes over, a statement re-sent):
  // what the exact pairing left on both sides pairs one to one, in line order, by the bucket's
  // settle figures (currency, amount to the coin, day within a day) and a merchant that matches or
  // differs only in rendering (a terminal code, punctuation: `merchantRenderingKey`).
  const movesAll = [...moves.moves, ...fan.moves];
  const pairedFrom = new Set(movesAll.map((m) => m.from.lineId));
  const pairedTo = new Set(movesAll.map((m) => m.to.lineId));
  // Only lines of the same close (close day and currency) pair, and each pass runs over every gone
  // line before the next, looser one: the same merchant, then a matching or re-rendered one.
  const takeoverFrom = new Set<number>();
  const closeOfDoc = new Map(input.incoming.map((st) => [st.key, st]));
  const candidates = [...live.values()]
    .filter((d) => d.doc && !d.installment_flag)
    .sort((a, b) => a.id - b.id);
  const gone = [...vanished]
    .sort((a, b) => a - b)
    .filter((id) => !pairedFrom.has(id) && removeWhy.get(id)?.why === "replaced_statement_line_gone" && !fileById.get(id)!.installment_flag);
  const sameMerchant = (a: string | null, b: string | null) => String(a ?? "").trim().toUpperCase() === String(b ?? "").trim().toUpperCase();
  const renderingMatch = (a: string | null, b: string | null) => {
    const ra = merchantRenderingKey(String(a ?? ""));
    return merchantsMatchForCrossDedupe(a, b) || (ra !== "" && ra === merchantRenderingKey(String(b ?? "")));
  };
  for (const merchantMatches of [sameMerchant, renderingMatch]) {
    for (const id of gone) {
      if (takeoverFrom.has(id)) continue;
      const l = fileById.get(id)!;
      const target = candidates.find((d) => {
        if (pairedTo.has(d.id)) return false;
        const st = closeOfDoc.get(d.doc!.statement_key)!;
        if (st.close !== l.statement_close) return false;
        return sameBucketLineFigures(l, { line: d, currency: st.currency }) && merchantMatches(l.merchant, d.merchant);
      });
      if (!target) continue;
      pairedTo.add(target.id);
      takeoverFrom.add(id);
      groups.fold(docToken(target.id), lineToken(id));
    }
  }
  // A re-imported statement whose line changed amount (a parser fix): what is left of one close
  // pairs one to one when the choice is unambiguous — the one gone and the one written line of a
  // day, currency and merchant (letters and digits). A key with several lines on either side pairs
  // nothing; its gone lines are reported. A different merchant at the same amount never pairs here
  // (the takeover pass above already pairs a re-rendered one): a parser fix that drops a phantom
  // line and adds a missed one of that day and amount must not hand the phantom's identity over.
  const rootsWithRows = new Set(
    [...input.file_lines.map((l) => lineToken(l.id)), ...input.annulments.map((a) => annulToken(a.id))].map((t) => groups.find(t))
  );
  const reimportChanged = new Set<number>();
  const reimportAmbiguous = new Set<number>();
  const dayMerchantKey = (close: string, l: PlanLineColumns): string | null => {
    const m = merchantLettersAndDigits(l.merchant);
    const day = linePurchaseIso(l);
    return m && day ? `${close}|${l.currency}|${day}|${m}` : null;
  };
  const goneByKey = new Map<string, number[]>();
  for (const id of gone) {
    if (takeoverFrom.has(id)) continue;
    const l = fileById.get(id)!;
    const k = dayMerchantKey(l.statement_close, l);
    if (k) goneByKey.set(k, [...(goneByKey.get(k) ?? []), id]);
  }
  const docsByKey = new Map<string, LiveLine[]>();
  for (const d of candidates) {
    if (pairedTo.has(d.id) || rootsWithRows.has(groups.find(docToken(d.id)))) continue;
    const k = dayMerchantKey(closeOfDoc.get(d.doc!.statement_key)!.close, d);
    if (k) docsByKey.set(k, [...(docsByKey.get(k) ?? []), d]);
  }
  for (const [k, ids] of goneByKey) {
    const docs = docsByKey.get(k) ?? [];
    if (docs.length === 0) continue;
    if (ids.length !== 1 || docs.length !== 1) {
      for (const id of ids) reimportAmbiguous.add(id);
      continue;
    }
    const [id] = ids as [number];
    const [d] = docs as [LiveLine];
    pairedTo.add(d.id);
    reimportChanged.add(id);
    groups.fold(docToken(d.id), lineToken(id));
  }
  if (takeoverFrom.size + reimportChanged.size > 0) {
    plan.ambiguous = plan.ambiguous.filter((a) => !a.rows.every((r) => r.kind === "line" && (takeoverFrom.has(r.id) || reimportChanged.has(r.id))));
  }
  const countsDiffer = new Set(plan.ambiguous.flatMap((a) => (a.docs.length === 0 ? a.rows.filter((r) => r.kind === "line").map((r) => r.id) : [])));

  const fileRowOfToken = (t: Token): FileRowRef | null => {
    if (t.startsWith("L")) {
      const id = Number(t.slice(1));
      return fileById.has(id) ? { kind: "line", id } : null;
    }
    const id = Number(t.slice(1));
    return input.annulments.some((a) => a.id === id) ? { kind: "annulled_purchase", id } : null;
  };
  const fileTokens: Token[] = [
    ...input.file_lines.map((l) => lineToken(l.id)),
    ...input.annulments.map((a) => annulToken(a.id)),
  ];
  const membersOf = (docVid: number): Token[] => {
    const root = groups.find(docToken(docVid));
    return fileTokens.filter((t) => groups.find(t) === root);
  };
  const arrivalOf = (row: FileRowRef): FlowArrival =>
    row.kind === "line" ? fileById.get(row.id)!.arrival : input.annulments.find((a) => a.id === row.id)!.arrival;
  /** Earliest seen first: the older arrival (`arrivalRank`), ties by the lower id. */
  const earliestFirst = (a: FileRowRef, b: FileRowRef): number =>
    compareArrival(arrivalOf(a), arrivalOf(b)) || a.id - b.id || (a.kind === b.kind ? 0 : a.kind === "line" ? -1 : 1);
  const whyOf = (row: FileRowRef, docVid: number): KeepReason => {
    if (row.kind === "annulled_purchase") return "annulment_billed";
    const settled = settledFrom.get(row.id);
    if (settled && settled.to === docVid) return settled.by as KeepReason;
    if (restated.some((r) => r.from === row.id && r.to === docVid)) return "another_shape";
    if (takeoverFrom.has(row.id)) return "source_takeover";
    if (reimportChanged.has(row.id)) return "reimport_changed";
    const by = adoptedBy.get(row.id);
    if (by === "parser_row_id") return "reimport_parser_row";
    if (by === "fan_out") return "reimport_fan_out";
    if (by === "copy") return "reimport_copy";
    return "reimport_identity";
  };
  const claimed = new Set<string>();
  const docsByRoot = new Map<Token, DocLineRef[]>();
  for (const doc of inserted) {
    const root = groups.find(docToken(virtualOfDoc.get(refOf(doc))!));
    docsByRoot.set(root, [...(docsByRoot.get(root) ?? []), doc]);
  }
  for (const doc of inserted) {
    const vid = virtualOfDoc.get(refOf(doc))!;
    const sharing = docsByRoot.get(groups.find(docToken(vid)))!;
    const members = membersOf(vid)
      .map(fileRowOfToken)
      .filter((r): r is FileRowRef => r != null)
      .sort(earliestFirst);
    if (sharing.length > 1 && refOf(sharing[0]!) !== refOf(doc)) {
      // Two document lines would end on one row.
      plan.ambiguous.push({
        what: `two document lines end on one flow (with ${refOf(sharing[0]!).replace(/\t/g, " | ")})`,
        rows: members,
        docs: [doc],
      });
      continue;
    }
    if (members.length === 0) {
      const line = live.get(vid)!;
      plan.insert.push({
        doc,
        arrival: line.installment_flag ? "none" : "stamp",
        copies_classification_from: copiesFrom.get(vid) ?? null,
      });
      continue;
    }
    const keptRow = members[0]!;
    plan.keep.push({ row: keptRow, doc, why: whyOf(keptRow, vid) });
    for (const r of members) claimed.add(`${r.kind}:${r.id}`);
    for (const r of members.slice(1)) plan.fold.push({ row: r, into: keptRow, doc, why: whyOf(r, vid) });
  }
  // A vanished line whose flow folds into a row on file that stayed (a removed duplicate copy); a
  // copy of a document line went with that line's group above (kept, folded, or ambiguous).
  for (const m of adoptions.filter((m) => m.by === "survivor" && !live.get(m.to.lineId)?.doc)) {
    if (claimed.has(`line:${m.from.lineId}`)) continue;
    claimed.add(`line:${m.from.lineId}`);
    plan.fold.push({
      row: { kind: "line", id: m.from.lineId },
      into: { kind: "line", id: m.to.lineId },
      doc: null,
      why: "survivor_copy",
    });
  }
  // A settlement by a statement line already on file (its twin's statement arrived first, a late
  // listing of the purchase sits in the bucket): the bucket line, or the annulled purchase it billed,
  // folds into that line — the line's assignments win, the bucket line's fill the rest.
  const docVids = new Set(virtualOfDoc.values());
  const settledOnFile = (to: number) => !docVids.has(to) && fileById.has(to);
  const foldOnFile = (row: FileRowRef, into: number, why: KeepReason) => {
    const key = `${row.kind}:${row.id}`;
    if (claimed.has(key)) return;
    claimed.add(key);
    plan.fold.push({ row, into: { kind: "line", id: into }, doc: null, why });
  };
  for (const [from, s] of settledFrom) if (settledOnFile(s.to)) foldOnFile({ kind: "line", id: from }, s.to, s.by as KeepReason);
  for (const r of restated) if (settledOnFile(r.to)) foldOnFile({ kind: "line", id: r.from }, r.to, "another_shape");
  for (const [annulmentId, lineId] of billedAnnulments) {
    if (!settledOnFile(lineId)) continue;
    const fresh = annulledNew.find((n) => n.vid === annulmentId);
    foldOnFile(fresh ? { kind: "line", id: fresh.line.id } : { kind: "annulled_purchase", id: annulmentId }, lineId, "annulment_billed");
  }
  // A dedupe or fuzzy hit on a row on file keeps that row — unless the row goes in this import (a
  // plan supersedes it): then the document line writes nothing and the row is removed.
  const settledDocs = new Set<string>();
  for (const k of skipKeeps) {
    if (vanished.has(k.row)) continue;
    const key = `line:${k.row}`;
    // A row another document line already restates: this line repeats it and writes nothing (its skip).
    if (claimed.has(key)) continue;
    settledDocs.add(refOf(k.doc));
    claimed.add(key);
    plan.keep.push({ row: { kind: "line", id: k.row }, doc: k.doc, why: k.why });
  }
  for (const s of skips.values()) {
    if (settledDocs.has(refOf(s.doc))) continue;
    plan.skip.push(s);
  }

  // Rows on file: annulled, moved, kept prepayment lines, removed.
  for (const a of annulledNew) {
    const billed = billedAnnulments.has(a.vid);
    if (!billed) plan.annul.push({ line_id: a.line.id, billing_month: a.billing_month, annulled_on: a.annulled_on });
  }
  for (const [id, bm] of movedLines) plan.move_to_open.push({ line_id: id, billing_month: bm });
  plan.kept_plan_prepayment.push(...keptPrepayment);
  plan.annulments_credited.push(...credited);
  const annulledIds = new Set(annulledNew.filter((a) => !billedAnnulments.has(a.vid)).map((a) => a.line.id));
  for (const id of [...vanished].sort((a, b) => a - b)) {
    if (claimed.has(`line:${id}`) || annulledIds.has(id)) continue;
    const r = removeWhy.get(id)!;
    const line = fileById.get(id)!;
    let why = r.why;
    const tagged = taggedPlan.get(id);
    if (why === "settled_by_statement" && !settledFrom.has(id)) {
      why = restated.some((x) => x.from === id)
        ? "another_shape"
        : tagged || findPlanAmong(input.plans_after, line.merchant, linePurchaseIso(line) ?? "", Math.abs(line.amount ?? 0), line.currency)
          ? "covered_by_plan"
          : unannullableReason(line.kind);
    }
    const ambiguity = countsDiffer.has(id) ? "counts_differ" : reimportAmbiguous.has(id) || severalCandidates.has(id) ? "several_candidates" : null;
    plan.remove.push({
      row: { kind: "line", id },
      why,
      ...(r.plan_id != null ? { plan_id: r.plan_id } : {}),
      ...(why === "covered_by_plan" && tagged
        ? {
            plan_facts: {
              purchase_date: tagged.purchase_date,
              total_amount: tagged.total_amount,
              currency: tagged.currency,
              cuotas_totales: tagged.cuotas_totales,
              merchant: tagged.merchant,
              twin_index: tagged.twin_index,
            },
          }
        : {}),
      ...(ambiguity ? { ambiguity } : {}),
    });
  }

  for (const t of undecidedTwins) {
    const printed = t.toLineIds.map((id) => {
      const d = docOfVirtual.get(id);
      return `«${live.get(id)!.merchant ?? ""}» (${d ? `line #${d.index + 1}` : `line ${id} on file`})`;
    });
    plan.ambiguous.push({
      what: `two charges of one day and amount hold different categories, notes or links, and the names do not say which is ${printed.join(" and which is ")}`,
      rows: t.fromLineIds.map((id) => ({ kind: "line", id })),
      docs: [],
    });
  }

  assertExclusiveOutcomes(plan, input, { touched: new Set([...vanished, ...movedLines.keys(), ...keptPrepayment]) });
  assertPlanNamesRowsOnFile(plan, input);
  return plan;
}

/** What a plan's row ids are checked against: the rows on file and the documents, for the message. */
export type PlanRowsOnFile = {
  file_lines: readonly { id: number }[];
  annulments: readonly { id: number }[];
  incoming: readonly { key: string; lines: readonly { merchant: string | null }[] }[];
};

/**
 * Every row a plan names as on file — kept, folded, a fold's target, removed, annulled, moved, a kept
 * prepayment line, a credited annulment — is a row on file (a card line or an annulled purchase),
 * never a planning id of a document line not written yet. Throws naming the row and the document
 * line, so the document is refused before anything is written (the planner calls it on its plan,
 * the apply on the plan it is handed).
 */
export function assertPlanNamesRowsOnFile(plan: CardStatementLinePlan, onFile: PlanRowsOnFile): void {
  const lines = new Set(onFile.file_lines.map((l) => l.id));
  const annulments = new Set(onFile.annulments.map((a) => a.id));
  const statements = new Map(onFile.incoming.map((st) => [st.key, st]));
  const docLabel = (d: DocLineRef | null): string => {
    if (!d) return "a removed copy";
    const merchant = statements.get(d.statement_key)?.lines[d.index]?.merchant;
    return `document ${d.statement_key.split("\t")[1] ?? d.statement_key} line #${d.index + 1}${merchant ? ` «${merchant}»` : ""}`;
  };
  const rowLabel = (r: FileRowRef): string => `${r.kind === "line" ? "line" : "annulled purchase"} ${r.id}`;
  const problems: string[] = [];
  const check = (r: FileRowRef, role: () => string) => {
    if ((r.kind === "line" ? lines : annulments).has(r.id)) return;
    problems.push(`the plan names ${rowLabel(r)} as a row on file, and no such row is on file: ${role()}`);
  };
  const line = (id: number): FileRowRef => ({ kind: "line", id });
  for (const k of plan.keep) check(k.row, () => `the row kept for ${docLabel(k.doc)}`);
  for (const f of plan.fold) {
    check(f.row, () => `the fold of ${rowLabel(f.row)} into ${rowLabel(f.into)} (${docLabel(f.doc)})`);
    check(f.into, () => `the fold target of ${rowLabel(f.row)} (${docLabel(f.doc)})`);
  }
  for (const r of plan.remove) check(r.row, () => `a row removed (${r.why})`);
  for (const a of plan.annul) check(line(a.line_id), () => `a bucket line annulled`);
  for (const m of plan.move_to_open) check(line(m.line_id), () => `a line moved to the open facturación`);
  for (const id of plan.kept_plan_prepayment) check(line(id), () => `a plan-prepayment line kept`);
  for (const c of plan.annulments_credited) {
    if (c.annulled_purchase_id != null) check({ kind: "annulled_purchase", id: c.annulled_purchase_id }, () => `an annulment credited by ${docLabel(c.doc)}`);
    if (c.bucket_line_id != null) check(line(c.bucket_line_id), () => `a bucket line annulled and credited by ${docLabel(c.doc)}`);
  }
  for (const a of plan.ambiguous) for (const r of a.rows) check(r, () => `an ambiguous outcome (${a.what}) with ${a.docs.map(docLabel).join(", ") || "no document line"}`);
  if (problems.length > 0) throw new Error(`statement-line plan: ${problems.join("; ")}`);
}

/**
 * Every document line ends in exactly one outcome (keep, insert, skip, ambiguous) and every row on
 * file the import touches in exactly one (keep, fold, remove, annul, move, kept prepayment); a row
 * in none of them is untouched. Throws otherwise: the outcome sets are a partition by construction.
 */
function assertExclusiveOutcomes(plan: CardStatementLinePlan, input: CardStatementLinePlanInput, opts: { touched: ReadonlySet<number> }): void {
  const docs = new Map<string, number>();
  const countDoc = (d: DocLineRef) => docs.set(refOf(d), (docs.get(refOf(d)) ?? 0) + 1);
  for (const k of plan.keep) countDoc(k.doc);
  for (const i of plan.insert) countDoc(i.doc);
  for (const s of plan.skip) countDoc(s.doc);
  for (const a of plan.ambiguous) a.docs.forEach(countDoc);
  const problems: string[] = [];
  for (const st of input.incoming) {
    st.lines.forEach((_, index) => {
      const n = docs.get(refOf({ statement_key: st.key, index })) ?? 0;
      if (n !== 1) problems.push(`document line ${st.key.replace(/\t/g, " | ")} #${index} is in ${n} outcomes`);
    });
  }
  const rows = new Map<string, number>();
  const countRow = (key: string) => rows.set(key, (rows.get(key) ?? 0) + 1);
  for (const k of plan.keep) countRow(`${k.row.kind}:${k.row.id}`);
  for (const f of plan.fold) countRow(`${f.row.kind}:${f.row.id}`);
  for (const r of plan.remove) countRow(`line:${r.row.id}`);
  for (const a of plan.annul) countRow(`line:${a.line_id}`);
  for (const m of plan.move_to_open) countRow(`line:${m.line_id}`);
  for (const id of plan.kept_plan_prepayment) countRow(`line:${id}`);
  for (const [key, n] of rows) if (n !== 1) problems.push(`${key} is in ${n} outcomes`);
  for (const id of opts.touched) if (!rows.has(`line:${id}`)) problems.push(`line:${id} is touched but in no outcome`);
  if (problems.length > 0) throw new Error(`statement-line planner: outcomes overlap: ${problems.join("; ")}`);
}

export { compareArrival } from "../flows/flowFirstSeen.js";
