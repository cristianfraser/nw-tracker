/**
 * Card lines that are one purchase across two rows (docs/untangle-flow-identity.md, F9 step 4).
 *
 * The recogniser, pure (`planCcLineMoves`): a line that vanished is paired with one that appeared
 * first by the same parser_row_id, then by identity — account, statement currency, date, amounts,
 * cuota numbers and the merchant's letters and digits. Lines of one identity pair by the shop's name
 * as printed, then in id order (print order); a group whose counts disagree is reported, never
 * guessed; a vanished line whose identity matches exactly one line that stayed is a removed copy of
 * it. The statement-line planner pairs a re-imported statement's lines with it
 * (`cards/statementLinePlan.ts`), before anything is written.
 *
 * The adoption (`adoptCardLineMoves`): a statement line paired with a vanished one takes over its
 * flow, so the category, «Único», note, big group, pieces and links stay where the user put them. A
 * new line beside kept lines of its identity copies their category and big group (a copy move). A
 * line's own category override is keyed by line id (`snapshotLineCategories` /
 * `restoreLineCategories`).
 */
import { minorAmountSql } from "../moneySql.js";
import { db } from "../db.js";
import { buildExpenseKey } from "../expenseKeys.js";
import { generalRuleCategoryIdReaching } from "../expenseCategoryRules.js";
import { statementLineDateIso } from "../ccInstallmentPayBy.js";
import { adoptFlow, flowExists, rowFlowId } from "./flowAdoption.js";
import { ensureFlowForKey, flowIdForKey } from "./flowIdentity.js";
import { FLOW_HOLDING_TABLES } from "./flowTriggerSpecs.js";
import { legacyAmountColumn, legacyAmountSlots } from "../cards/statementStorage.js";
import { roundToMinorIn } from "../displayUnits.js";
import { pairOneToOne } from "../matching/pairing.js";
import { normalizeMerchantText } from "nw-tracker-contracts";

export type CcLineIdentitySource = {
  account_id: number;
  currency: string;
  transaction_date: string | null;
  posting_date: string | null;
  merchant: string | null;
  /** The line's amount, in its own currency (`line_currency`). */
  amount: number | null;
  line_currency: string;
  installment_flag: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
};

export type CcLineRef = {
  lineId: number;
  accountId: number;
  /** Null for synthetic / missing parser ids (their key is not `line-pr:`). */
  parserRowId: string | null;
  installment: boolean;
  identity: string;
  /** The shop as printed: it tells apart lines of one identity whose names differ in punctuation. */
  merchant: string | null;
  /** The line's flow when it was read (it outlives a line a re-import deleted). */
  flowId?: number | null;
};

export type CcLineMove = {
  from: CcLineRef;
  to: CcLineRef;
  by: "parser_row_id" | "identity" | "survivor" | "fan_out";
  /**
   * Copy instead of adopting: a new identical line beside a kept one gets its category and big
   * group (never the note or pieces: an identical same-day charge can be its own purchase). The
   * recogniser's fan-out marks the extra lines of a split re-parse as copies too.
   */
  copy?: boolean;
};

export type CcLineMovePlan = {
  moves: CcLineMove[];
  /** Vanished lines whose identity group has a different number of appeared lines. */
  ambiguous: CcLineRef[];
  /** The same, grouped with the appeared lines of their identity (id order). */
  ambiguousGroups: { olds: CcLineRef[]; news: CcLineRef[] }[];
  /** Appeared lines nothing vanished for, beside lines of their identity that stayed. */
  besideSurvivors: { survivors: CcLineRef[]; news: CcLineRef[] }[];
  /** Vanished lines with no appeared line of the same identity (deleted for real). */
  gone: CcLineRef[];
};

/** A merchant's letters and digits, upper case: the identity's merchant. */
export function merchantLettersAndDigits(merchant: string | null): string {
  return String(merchant ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * A line's re-import identity, recomputed on every run (never stored). Its amount part names the
 * line's amount in every currency: a peso or dollar line in the legacy two-slot view
 * (`legacyAmountSlots`: pesos, then dollar cents — the identities those lines always had, so their
 * re-imports pair exactly as before), a line in any other currency as `<currency>:<minor units>` in
 * the peso slot, so two same-day lines of one merchant at different amounts never share an identity.
 */
export function ccLineIdentity(row: CcLineIdentitySource): string {
  const slots = legacyAmountSlots({ amount: row.amount, currency: row.line_currency }, null);
  const usdCents = slots.amount_usd == null ? "" : String(roundToMinorIn(slots.amount_usd, "usd"));
  const amountPart =
    legacyAmountColumn(row.line_currency) != null
      ? (slots.amount_clp ?? "")
      : row.amount == null
        ? ""
        : `${row.line_currency}:${roundToMinorIn(row.amount, row.line_currency)}`;
  return [
    row.account_id,
    row.currency,
    statementLineDateIso(row) ?? "",
    amountPart,
    usdCents,
    row.installment_flag,
    row.nro_cuota_current ?? "",
    row.nro_cuota_total ?? "",
    merchantLettersAndDigits(row.merchant),
  ].join("|");
}

function usableParserRowId(raw: string | null): string | null {
  const t = String(raw ?? "").trim();
  return t && !t.startsWith("synthetic:") ? t : null;
}

export function ccLineRefFromRow(
  row: CcLineIdentitySource & { id: number; parser_row_id: string | null; flow_id?: number | null }
): CcLineRef {
  return {
    flowId: row.flow_id ?? null,
    lineId: row.id,
    accountId: row.account_id,
    parserRowId: usableParserRowId(row.parser_row_id),
    installment: row.installment_flag === 1,
    identity: ccLineIdentity(row),
    merchant: row.merchant,
  };
}

export const CC_LINE_REF_SELECT = `
  SELECT l.id, s.account_id, s.currency, l.transaction_date, l.posting_date, l.merchant,
         ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency AS line_currency, l.installment_flag, l.nro_cuota_current, l.nro_cuota_total,
         l.parser_row_id, l.flow_id
  FROM cc_statement_lines l
  JOIN cc_statements s ON s.id = l.statement_id`;

type CcLineRefRow = CcLineIdentitySource & { id: number; parser_row_id: string | null; flow_id: number | null };

/**
 * The recogniser: pairs each vanished line with the appeared line that is the same purchase (pure). `survivors`
 * are the lines present before and after; a vanished line nothing appeared for falls back to the
 * one survivor of its identity.
 *
 * `decided` names the vanished lines another rule already paired (a bucket line and the statement
 * line that bills it: vanished id → appeared id). A line has one counterpart, so such a pair is
 * repeated here, never made again another way, and only what is left of its identity is paired.
 */
export function planCcLineMoves(
  vanished: CcLineRef[],
  appeared: CcLineRef[],
  survivors: CcLineRef[] = [],
  decided: ReadonlyMap<number, number> = new Map()
): CcLineMovePlan {
  const moves: CcLineMove[] = [];
  const ambiguous: CcLineRef[] = [];
  const ambiguousGroups: { olds: CcLineRef[]; news: CcLineRef[] }[] = [];
  const besideSurvivors: { survivors: CcLineRef[]; news: CcLineRef[] }[] = [];
  const gone: CcLineRef[] = [];
  const claimed = new Set<number>();

  const appearedByPrid = new Map<string, CcLineRef>();
  for (const a of appeared) {
    if (a.parserRowId) appearedByPrid.set(`${a.accountId}|${a.parserRowId}`, a);
  }
  const rest: CcLineRef[] = [];
  for (const v of vanished) {
    const hit = v.parserRowId ? appearedByPrid.get(`${v.accountId}|${v.parserRowId}`) : undefined;
    if (hit && !claimed.has(hit.lineId)) {
      claimed.add(hit.lineId);
      moves.push({ from: v, to: hit, by: "parser_row_id" });
    } else {
      rest.push(v);
    }
  }

  const group = (refs: CcLineRef[]) => {
    const m = new Map<string, CcLineRef[]>();
    for (const r of refs) {
      const list = m.get(r.identity) ?? [];
      list.push(r);
      m.set(r.identity, list);
    }
    for (const list of m.values()) list.sort((a, b) => a.lineId - b.lineId);
    return m;
  };
  const appearedByIdentity = group(appeared.filter((a) => !claimed.has(a.lineId)));
  // A line re-inserted under the same parser_row_id (a replaced statement) stayed, too.
  const survivorsByIdentity = group([
    ...survivors,
    ...moves.filter((m) => m.by === "parser_row_id").map((m) => m.to),
  ]);
  const restByIdentity = group(rest);
  for (const [identity, news] of appearedByIdentity) {
    const kept = survivorsByIdentity.get(identity);
    if (kept && !restByIdentity.has(identity)) besideSurvivors.push({ survivors: kept, news });
  }
  for (const [identity, all] of restByIdentity) {
    const news = appearedByIdentity.get(identity) ?? [];
    const settled = new Map<CcLineRef, CcLineRef>();
    // A line decided onto a line of another identity (dated a day apart) has no say in this group.
    const olds = all.filter((old) => {
      const to = decided.get(old.lineId);
      if (to == null) return true;
      const target = news.find((n) => n.lineId === to);
      if (target) settled.set(old, target);
      return target != null;
    });
    if (olds.length === 0) continue;
    const taken = new Set(settled.values());
    const open = olds.filter((o) => !settled.has(o));
    const free = news.filter((n) => !taken.has(n));
    const kept = survivorsByIdentity.get(identity) ?? [];
    if (news.length === 0 && kept.length === 1) {
      for (const from of olds) moves.push({ from, to: kept[0]!, by: "survivor" });
    } else if (news.length === 0) {
      gone.push(...olds);
    } else if (news.length === 1 && olds.length > 1) {
      // Several copies of one line, the decided one among them.
      ambiguous.push(...open);
      ambiguousGroups.push({ olds, news });
    } else {
      for (const [from, to] of settled) moves.push({ from, to, by: "identity" });
      if (open.length === 0) continue;
      if (open.length === free.length) {
        // The same name as printed first, then print order.
        const named = pairOneToOne(open, free, {
          strategy: "nearest_global",
          accepts: () => true,
          distance: (a, b) => (normalizeMerchantText(a.merchant) === normalizeMerchantText(b.merchant) ? 0 : 1),
        });
        for (const p of named.pairs) moves.push({ from: p.left, to: p.right, by: "identity" });
      } else {
        ambiguous.push(...open);
        ambiguousGroups.push({ olds: open, news: free.length > 0 ? free : news });
      }
    }
  }
  return { moves, ambiguous, ambiguousGroups, besideSurvivors, gone };
}


function linePrKey(ref: CcLineRef): string | null {
  return !ref.installment && ref.parserRowId ? buildExpenseKey({ kind: "line_pr", parserRowId: ref.parserRowId }) : null;
}

/** A line's flow: the one read with it, else its current one. */
function refFlowId(ref: CcLineRef): number | null {
  return ref.flowId !== undefined ? ref.flowId : rowFlowId("cc_statement_lines", ref.lineId);
}

/**
 * Where a line's key-named rows (category, note, big group) are: the flow its key answers to — the
 * line's own, unless an older flow still answers to that key — else the line's flow.
 */
function keyedRowsFlowId(ref: CcLineRef): number | null {
  const key = linePrKey(ref);
  return (key ? flowIdForKey(key) : null) ?? refFlowId(ref);
}

/** Holding tables whose rows sit on a portion and piece of the flow (the others: one set per flow). */
const KEYED_HOLDING_TABLES = new Set<string>(["flow_categories", "flow_notes", "flow_big_groups"]);

/** The tables where both flows hold a row (the arriving flow's row wins; reported). */
function holdingConflicts(a: number, b: number): string[] {
  return FLOW_HOLDING_TABLES.filter(
    (t) =>
      db
        .prepare(
          `SELECT 1 FROM ${t} x JOIN ${t} y ON y.flow_id = ? ${KEYED_HOLDING_TABLES.has(t) ? "AND y.portion = x.portion AND y.piece_seq = x.piece_seq" : ""}
           WHERE x.flow_id = ? LIMIT 1`
        )
        .get(b, a) != null
  );
}

export type CardLineAdoptionResult = {
  /** Lines that took over the flow of the line they replace. */
  adopted: number;
  /** Lines that got copies of another line's classification (a split re-parse, a new twin). */
  copied: number;
  /** Pairings that were not by the same parser row: by identity, a surviving copy, a split re-parse. */
  pairings: { by: CcLineMove["by"]; from_line_id: number; to_line_id: number }[];
  /** Both flows held a row in these tables; the arriving line's row was kept. */
  conflicts: { from_line_id: number; to_line_id: number; tables: string[] }[];
};

function emptyResult(): CardLineAdoptionResult {
  return { adopted: 0, copied: 0, pairings: [], conflicts: [] };
}

/** Copies the category and big group onto a line. */
function copyAssignments(move: CcLineMove, out: CardLineAdoptionResult): void {
  const fromFlow = keyedRowsFlowId(move.from);
  const toKey = linePrKey(move.to);
  if (!flowExists(fromFlow) || !toKey) return;
  let copied = false;
  for (const t of ["flow_categories", "flow_big_groups"]) {
    const rows = db.prepare(`SELECT * FROM ${t} WHERE flow_id = ?`).all(fromFlow) as Record<string, unknown>[];
    if (rows.length === 0) continue;
    const toFlow = ensureFlowForKey(toKey);
    for (const r of rows) {
      const cols = Object.keys(r);
      const vals = cols.map((c) => (c === "flow_id" ? toFlow : r[c]));
      copied =
        db.prepare(`INSERT OR IGNORE INTO ${t} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(vals as never[]))
          .changes > 0 || copied;
    }
  }
  if (copied) out.copied += 1;
}

/** Performs moves: the replacing line takes over the replaced line's flow; a copy move copies its classification. */
export function adoptCardLineMoves(moves: readonly CcLineMove[]): CardLineAdoptionResult {
  const out = emptyResult();
  for (const move of moves) {
    if (move.by !== "parser_row_id") out.pairings.push({ by: move.by, from_line_id: move.from.lineId, to_line_id: move.to.lineId });
    if (move.copy) {
      copyAssignments(move, out);
      continue;
    }
    if (move.from.installment || move.to.installment) continue;
    // The replaced line's flow; when it went with its row (it held nothing), the flow its key
    // still answers to (an older flow of the same purchase).
    const lineFlow = refFlowId(move.from);
    const oldFlow = flowExists(lineFlow) ? lineFlow : keyedRowsFlowId(move.from);
    const newFlow = rowFlowId("cc_statement_lines", move.to.lineId) ?? refFlowId(move.to);
    if (!flowExists(oldFlow) || newFlow == null || oldFlow === newFlow) continue;
    const tables = holdingConflicts(oldFlow, newFlow);
    if (tables.length > 0) out.conflicts.push({ from_line_id: move.from.lineId, to_line_id: move.to.lineId, tables });
    adoptFlow({ survivor: oldFlow, arriving: newFlow }, { prefer: "arriving", key: linePrKey(move.to), previousKey: linePrKey(move.from) });
    out.adopted += 1;
  }
  return out;
}

/**
 * A re-parse that splits one printed line into several (or merges several into one) leaves an
 * identity group whose counts differ. When every old line of it carries the same assignments
 * (`signature`), they belong to each new line alike: the old lines pair in order and the extra new
 * lines get copies (extra old lines fold into the first new one). A group whose old lines disagree
 * stays unpaired. Pure.
 */
export function fanOutUniformGroupsGiven(
  groups: readonly { olds: CcLineRef[]; news: CcLineRef[] }[],
  signature: (ref: CcLineRef) => string | null
): {
  moves: CcLineMove[];
  fannedOut: Set<number>;
} {
  const moves: CcLineMove[] = [];
  const fannedOut = new Set<number>();
  for (const { olds, news } of groups) {
    const sigs = olds.map(signature);
    if (sigs[0] == null || sigs.some((x) => x !== sigs[0])) continue;
    const n = Math.min(olds.length, news.length);
    // Copies first: the adoptions below fold the source flows away.
    for (let i = n; i < news.length; i++) moves.push({ from: olds[0]!, to: news[i]!, by: "fan_out", copy: true });
    for (let i = 0; i < n; i++) moves.push({ from: olds[i]!, to: news[i]!, by: "fan_out" });
    for (let i = n; i < olds.length; i++) moves.push({ from: olds[i]!, to: news[0]!, by: "fan_out" });
    for (const o of olds) fannedOut.add(o.lineId);
  }
  return { moves, fannedOut };
}

/** A line's flows: the one its key's rows (category, note, big group) answer to, and its own (pieces, links). */
export function cardLineFlowIds(lineId: number): { keyed: number | null; own: number | null } {
  const row = db.prepare(`${CC_LINE_REF_SELECT} WHERE l.id = ?`).get(lineId) as CcLineRefRow | undefined;
  if (!row) throw new Error(`card line ${lineId}: not on file`);
  const ref = ccLineRefFromRow(row);
  const keyed = keyedRowsFlowId(ref);
  const own = refFlowId(ref);
  return { keyed: flowExists(keyed) ? keyed : null, own: flowExists(own) ? own : null };
}

/** What a line's flow carries, comparable across lines (null when it carries nothing). */
export function cardLineAssignmentSignature(ref: CcLineRef): string | null {
  const flowId = keyedRowsFlowId(ref);
  const partsFlowId = refFlowId(ref);
  if (!flowExists(flowId)) return null;
  const parts = [
    ...["flow_categories", "flow_big_groups", "flow_notes"].map((t) =>
      db.prepare(`SELECT portion, piece_seq, ${t === "flow_categories" ? "category_id" : t === "flow_notes" ? "notes" : "group_slug"} AS v FROM ${t} WHERE flow_id = ? ORDER BY portion, piece_seq`).all(flowId)
    ),
    db.prepare(`SELECT seq, kind, category_id, amount_minor, note FROM flow_parts WHERE flow_id = ? ORDER BY seq`).all(partsFlowId),
  ];
  return parts.every((p) => p.length === 0) ? null : JSON.stringify(parts);
}

/**
 * Everything the user or a matcher put on this line and not on another: its assignments, its own
 * category override, the rule of its shop, and its links (a refund, a receipt, a facturado payment,
 * a bill). Null when bare. Two lines with one signature are interchangeable for a pairing.
 */
export function cardLineFiledSignature(ref: CcLineRef): string | null {
  const flowId = refFlowId(ref);
  const rows = (sql: string, ...args: (number | null)[]) => db.prepare(sql).all(...args);
  const held = [
    cardLineAssignmentSignature(ref),
    ref.merchant == null ? null : generalRuleCategoryIdReaching(ref.merchant),
    rows(`SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`, ref.lineId),
    rows(`SELECT line_id FROM cc_planted_charge_lines WHERE line_id = ?`, ref.lineId),
    rows(`SELECT rowid AS id FROM flow_links WHERE flow_id = ? OR counterpart_flow_id = ? ORDER BY rowid`, flowId, flowId),
    rows(`SELECT flow_id, purchase_flow_id, amount_minor FROM card_refund_links WHERE flow_id = ? OR purchase_flow_id = ? ORDER BY flow_id, purchase_flow_id`, flowId, flowId),
    rows(`SELECT message_id FROM card_payment_receipt_claims WHERE flow_id = ?`, flowId),
    rows(`SELECT financing_link_id FROM cc_facturado_payment_charges WHERE flow_id = ? ORDER BY financing_link_id`, flowId),
    rows(`SELECT category_id FROM flow_refunds WHERE flow_id = ?`, flowId),
    rows(`SELECT rowid AS id FROM flow_link_rejections WHERE flow_id = ? ORDER BY rowid`, flowId),
  ];
  return held.every((h) => h == null || (Array.isArray(h) && h.length === 0)) ? null : JSON.stringify(held);
}

/**
 * A line's own category override (`cc_expense_line_categories`) names the line by id and cascades
 * with it, so a statement re-import that replaces a statement's lines snapshots them first and puts
 * each back on the line that comes back with the same parser row (else the same dedupe key). The
 * flow-keyed assignments need no snapshot: the re-imported line adopts its flow.
 */
export type LineCategorySnapshot = { byParserRowId: Map<string, number>; byDedupeKey: Map<string, number> };

export function snapshotLineCategories(accountId: number): LineCategorySnapshot {
  const byParserRowId = new Map<string, number>();
  const byDedupeKey = new Map<string, number>();
  const rows = db
    .prepare(
      `SELECT l.parser_row_id, l.dedupe_key, lc.category_id
       FROM cc_expense_line_categories lc
       JOIN cc_statement_lines l ON l.id = lc.statement_line_id
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ?`
    )
    .all(accountId) as { parser_row_id: string | null; dedupe_key: string | null; category_id: number }[];
  for (const r of rows) {
    const prid = String(r.parser_row_id ?? "").trim();
    if (prid) byParserRowId.set(prid, r.category_id);
    const dedupe = String(r.dedupe_key ?? "").trim();
    if (dedupe) byDedupeKey.set(dedupe, r.category_id);
  }
  return { byParserRowId, byDedupeKey };
}

/** Puts the snapshot's overrides back on the account's lines; returns how many lines got one. */
export function restoreLineCategories(accountId: number, snap: LineCategorySnapshot): number {
  const put = db.prepare(
    `INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)
     ON CONFLICT(statement_line_id) DO UPDATE SET category_id = excluded.category_id`
  );
  const lines = db
    .prepare(
      `SELECT l.id, l.parser_row_id, l.dedupe_key FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`
    )
    .all(accountId) as { id: number; parser_row_id: string | null; dedupe_key: string | null }[];
  let restored = 0;
  for (const l of lines) {
    let categoryId = snap.byParserRowId.get(String(l.parser_row_id ?? "").trim());
    if (categoryId == null) {
      const dedupe = String(l.dedupe_key ?? "").trim();
      if (dedupe) categoryId = snap.byDedupeKey.get(dedupe);
    }
    if (categoryId == null) continue;
    put.run(l.id, categoryId);
    restored += 1;
  }
  return restored;
}
