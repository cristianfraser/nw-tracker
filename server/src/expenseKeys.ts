/**
 * The one spelling of every expense purchase key (`purchase_key` in the assignment tables:
 * categories, «Único» rows, notes, big groups, deposit links, real-estate links). Every key is
 * built with {@link buildExpenseKey} and read with {@link parseExpenseKey}; nothing else tests a
 * key's prefix or slices it. Leaf module: no imports, so any reader can use it without a cycle.
 *
 * Families, newest identity first:
 * - `installment-h:<account>:<purchase day>:<cuotas>[:<total>]:<merchant key>[#twin:<n>]` — a
 *   statement's card plan by its identity; the total (in the plan currency's minor units: whole
 *   pesos, a dollar plan's cents, {@link planKeyTotal}) disambiguates same-identity plans and is absent
 *   when the ledger has none; `#twin:<n>` names the n-th of identical purchases printed on one
 *   statement (`cc_installment_purchases.twin_index`, absent for the first).
 * - `installment-pr:<parser row>` — a cuota line whose plan identity is unknown.
 * - `line-pr:<parser row>` — a one-shot card line.
 * - `line-fallback:<account>:<merchant key>:<purchase day or empty>` — a card line with no parser row.
 * - `line-fallback:missing:<line id>` — a line id that no longer exists (never matches a line).
 * - `checking-cartola:<account>:<period>:<day>:<pesos>:<cartola index>[:deposit]` — a cartola row.
 * - `checking-mv:<movement>[:deposit]` — any other checking movement (daily listing, mail-built rows).
 * - `synthetic-checking-gap-mirror:<mirror id>` — the line a checking gap mirror renders as.
 * - `manual:<expense entry id>`, `payslip:<payslip line id>`.
 * - `installment:<plan id>` — a card plan not from a statement (hand-entered, converted from a line,
 *   written from the card feed), by its id: only its id tells it apart from an identical purchase.
 * - `line:<line id>` — a retired form; still parsed so movers can recognise it.
 * - `annulled:<annulled purchase id>` — the annulment (refund) line of a card purchase the bank annulled
 *   before billing it (`cc_annulled_purchases`); the purchase itself keeps the key its bucket line carried.
 * - `<any key>#split:<seq>` — a piece of a line.
 */

export type CheckingPortion = "gastos" | "deposit";

export type ExpenseKey =
  | {
      kind: "installment_h";
      accountId: number;
      purchaseIso: string;
      cuotasTotal: number;
      /** The plan's total in its currency's minor units ({@link planKeyTotal}); null on the identity-only form. */
      totalMinor: number | null;
      merchantKey: string;
      /** Which of identical purchases on one statement (`twin_index`); absent or 0 for the first. */
      twin?: number;
    }
  | { kind: "installment_pr"; parserRowId: string }
  | { kind: "installment"; purchaseId: number }
  | { kind: "line_pr"; parserRowId: string }
  | { kind: "line"; lineId: number }
  | { kind: "line_fallback"; accountId: number; merchantKey: string; purchaseIso: string }
  | { kind: "line_fallback_missing"; lineId: number }
  | {
      kind: "checking_cartola";
      accountId: number;
      periodMonth: string;
      occurredOn: string;
      amountClp: string;
      cartolaIndex: number;
      portion: CheckingPortion;
    }
  | { kind: "checking_mv"; movementId: number; portion: CheckingPortion }
  | { kind: "gap_mirror"; mirrorId: number }
  | { kind: "manual"; entryId: number }
  | { kind: "payslip"; lineId: number }
  | { kind: "annulment"; annulledPurchaseId: number }
  | { kind: "split"; base: ExpenseKey; seq: number };

export type ExpenseKeyKind = ExpenseKey["kind"];

/**
 * Each family's leading text, for SQL that must filter stored keys by family (`substr(purchase_key,
 * 1, length(prefix)) = prefix`). Code outside SQL parses with {@link parseExpenseKey}.
 */
export const EXPENSE_KEY_PREFIXES = {
  installment_h: "installment-h:",
  installment_pr: "installment-pr:",
  installment: "installment:",
  line_pr: "line-pr:",
  line: "line:",
  line_fallback: "line-fallback:",
  checking_cartola: "checking-cartola:",
  checking_mv: "checking-mv:",
  gap_mirror: "synthetic-checking-gap-mirror:",
  manual: "manual:",
  payslip: "payslip:",
  annulment: "annulled:",
} as const;

const PREFIX = EXPENSE_KEY_PREFIXES;

const SPLIT_MARK = "#split:";
const TWIN_MARK = "#twin:";
const DEPOSIT_SUFFIX = ":deposit";
const MISSING_SEGMENT = "missing:";

function depositSuffix(portion: CheckingPortion): string {
  return portion === "deposit" ? DEPOSIT_SUFFIX : "";
}

function positiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * A plan total as its key states it: `amount` in minor units of a currency counted in
 * `minorDigits` decimals (pesos 0 — the whole pesos every peso key on file carries —, dollars and
 * euros 2, cents). Pure: callers read the digits (`planKeyTotalIn`, or a reader of their database).
 */
export function planKeyTotal(amount: number, minorDigits: number): number {
  return Math.round(amount * 10 ** minorDigits);
}

/**
 * Whether a statement cuota line's printed cuota (`cuota`) is the monthly cuota of a plan whose
 * total is `totalMinor` (its key total, {@link planKeyTotal}) in `cuotas` cuotas, both in one
 * currency counted in `minorDigits`: total ÷ cuotas within one coin — a peso, a cent — of the
 * printed cuota. The third tier of a statement cuota line's plan total (same-identity plans of
 * different totals); the key resolver reads it the same way.
 */
export function printedCuotaFitsPlanTotal(totalMinor: number, cuotas: number, cuota: number, minorDigits: number): boolean {
  // A cuota stated in cents is read in whole cents (30,10 × 100 is not exactly 3010 in floats).
  const cuotaMinor = minorDigits === 0 ? cuota : Math.round(cuota * 10 ** minorDigits);
  return Math.abs(totalMinor / cuotas - cuotaMinor) <= 1;
}

export function buildExpenseKey(key: ExpenseKey): string {
  switch (key.kind) {
    case "installment_h": {
      const total = key.totalMinor == null ? "" : `${key.totalMinor}:`;
      const twin = key.twin ? `${TWIN_MARK}${key.twin}` : "";
      return `${PREFIX.installment_h}${key.accountId}:${key.purchaseIso}:${key.cuotasTotal}:${total}${key.merchantKey}${twin}`;
    }
    case "installment_pr":
      return `${PREFIX.installment_pr}${key.parserRowId}`;
    case "installment":
      return `${PREFIX.installment}${key.purchaseId}`;
    case "line_pr":
      return `${PREFIX.line_pr}${key.parserRowId}`;
    case "line":
      return `${PREFIX.line}${key.lineId}`;
    case "line_fallback":
      return `${PREFIX.line_fallback}${key.accountId}:${key.merchantKey}:${key.purchaseIso}`;
    case "line_fallback_missing":
      return `${PREFIX.line_fallback}${MISSING_SEGMENT}${key.lineId}`;
    case "checking_cartola":
      return (
        `${PREFIX.checking_cartola}${key.accountId}:${key.periodMonth}:${key.occurredOn}:` +
        `${key.amountClp}:${key.cartolaIndex}${depositSuffix(key.portion)}`
      );
    case "checking_mv":
      return `${PREFIX.checking_mv}${key.movementId}${depositSuffix(key.portion)}`;
    case "gap_mirror":
      return `${PREFIX.gap_mirror}${key.mirrorId}`;
    case "manual":
      return `${PREFIX.manual}${key.entryId}`;
    case "payslip":
      return `${PREFIX.payslip}${key.lineId}`;
    case "annulment":
      return `${PREFIX.annulment}${key.annulledPurchaseId}`;
    case "split":
      if (key.base.kind === "split") throw new Error("a piece key cannot split a piece");
      return `${buildExpenseKey(key.base)}${SPLIT_MARK}${key.seq}`;
  }
}

/**
 * SQL for the key an assignment row stands for, built from its flow's key (`baseSql`), its portion
 * column (`'deposit'` adds the deposit suffix) and its piece column (a sequence adds the piece mark);
 * null columns are left out.
 */
export function expenseKeySql(baseSql: string, portionSql: string | null, pieceSql: string | null): string {
  const portion = portionSql ? ` || CASE WHEN ${portionSql} = 'deposit' THEN '${DEPOSIT_SUFFIX}' ELSE '' END` : "";
  const piece = pieceSql ? ` || CASE WHEN ${pieceSql} IS NULL THEN '' ELSE '${SPLIT_MARK}' || ${pieceSql} END` : "";
  return `(${baseSql}${portion}${piece})`;
}

/** The key a piece of `base` carries (`<base>#split:<seq>`). */
export function expensePieceKey(base: string, seq: number): string {
  return `${base}${expensePieceKeySuffix(seq)}`;
}

/** The suffix a piece appends to its line's key. */
export function expensePieceKeySuffix(seq: number): string {
  return `${SPLIT_MARK}${seq}`;
}

function parseInstallmentH(text: string): ExpenseKey | null {
  const twinMatch = /#twin:(\d+)$/.exec(text);
  const twin = twinMatch ? positiveInt(twinMatch[1]!) : null;
  if (twinMatch && !twin) return null;
  const rest = twinMatch ? text.slice(0, twinMatch.index) : text;
  const parts = rest.split(":");
  if (parts.length < 4) return null;
  const accountId = positiveInt(parts[0]!);
  const purchaseIso = parts[1] ?? "";
  const cuotasTotal = positiveInt(parts[2]!);
  const hasTotal = parts.length >= 5 && /^\d+$/.test(parts[3] ?? "");
  const totalMinor = hasTotal ? Number(parts[3]) : null;
  const merchantKey = (hasTotal ? parts.slice(4) : parts.slice(3)).join(":");
  if (accountId == null || !purchaseIso || cuotasTotal == null || !merchantKey) return null;
  return { kind: "installment_h", accountId, purchaseIso, cuotasTotal, totalMinor, merchantKey, ...(twin ? { twin } : {}) };
}

function parseLineFallback(rest: string): ExpenseKey | null {
  if (rest.startsWith(MISSING_SEGMENT)) {
    const lineId = positiveInt(rest.slice(MISSING_SEGMENT.length));
    return lineId == null ? null : { kind: "line_fallback_missing", lineId };
  }
  const first = rest.indexOf(":");
  const last = rest.lastIndexOf(":");
  if (first < 0 || last === first) return null;
  const accountId = positiveInt(rest.slice(0, first));
  const purchaseIso = rest.slice(last + 1);
  if (accountId == null || (purchaseIso !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(purchaseIso))) return null;
  return { kind: "line_fallback", accountId, merchantKey: rest.slice(first + 1, last), purchaseIso };
}

function splitPortion(rest: string): { body: string; portion: CheckingPortion } {
  return rest.endsWith(DEPOSIT_SUFFIX)
    ? { body: rest.slice(0, -DEPOSIT_SUFFIX.length), portion: "deposit" }
    : { body: rest, portion: "gastos" };
}

function parseCheckingCartola(rest: string): ExpenseKey | null {
  const { body, portion } = splitPortion(rest);
  const m = /^(\d+):([^:]+):(\d{4}-\d{2}-\d{2}):(-?\d+(?:\.\d+)?):(\d+)$/.exec(body);
  if (!m) return null;
  return {
    kind: "checking_cartola",
    accountId: Number(m[1]),
    periodMonth: m[2]!,
    occurredOn: m[3]!,
    amountClp: m[4]!,
    cartolaIndex: Number(m[5]),
    portion,
  };
}

function parseIdKey<K extends "installment" | "line" | "gap_mirror" | "manual" | "payslip" | "annulment">(
  kind: K,
  rest: string
): ExpenseKey | null {
  const id = positiveInt(rest);
  if (id == null) return null;
  switch (kind) {
    case "installment":
      return { kind, purchaseId: id };
    case "line":
      return { kind, lineId: id };
    case "gap_mirror":
      return { kind, mirrorId: id };
    case "manual":
      return { kind, entryId: id };
    case "payslip":
      return { kind, lineId: id };
    case "annulment":
      return { kind, annulledPurchaseId: id };
  }
  return null;
}

function parseBaseExpenseKey(text: string): ExpenseKey | null {
  // Longer prefixes first: `installment-h:` and `installment-pr:` both start with `installment`.
  if (text.startsWith(PREFIX.installment_h)) return parseInstallmentH(text.slice(PREFIX.installment_h.length));
  if (text.startsWith(PREFIX.installment_pr)) {
    const parserRowId = text.slice(PREFIX.installment_pr.length);
    return parserRowId ? { kind: "installment_pr", parserRowId } : null;
  }
  if (text.startsWith(PREFIX.installment)) return parseIdKey("installment", text.slice(PREFIX.installment.length));
  if (text.startsWith(PREFIX.line_pr)) {
    const parserRowId = text.slice(PREFIX.line_pr.length);
    return parserRowId ? { kind: "line_pr", parserRowId } : null;
  }
  if (text.startsWith(PREFIX.line_fallback)) return parseLineFallback(text.slice(PREFIX.line_fallback.length));
  if (text.startsWith(PREFIX.line)) return parseIdKey("line", text.slice(PREFIX.line.length));
  if (text.startsWith(PREFIX.checking_cartola)) return parseCheckingCartola(text.slice(PREFIX.checking_cartola.length));
  if (text.startsWith(PREFIX.checking_mv)) {
    const { body, portion } = splitPortion(text.slice(PREFIX.checking_mv.length));
    const movementId = positiveInt(body);
    return movementId == null ? null : { kind: "checking_mv", movementId, portion };
  }
  if (text.startsWith(PREFIX.gap_mirror)) return parseIdKey("gap_mirror", text.slice(PREFIX.gap_mirror.length));
  if (text.startsWith(PREFIX.manual)) return parseIdKey("manual", text.slice(PREFIX.manual.length));
  if (text.startsWith(PREFIX.payslip)) return parseIdKey("payslip", text.slice(PREFIX.payslip.length));
  if (text.startsWith(PREFIX.annulment)) return parseIdKey("annulment", text.slice(PREFIX.annulment.length));
  return null;
}

/**
 * Reads a stored or built key. Null when the text is not a key of any family (or malformed);
 * `buildExpenseKey(parseExpenseKey(k)!) === k` for every key this module builds.
 */
export function parseExpenseKey(text: string): ExpenseKey | null {
  const splitAt = text.lastIndexOf(SPLIT_MARK);
  if (splitAt >= 0) {
    const seq = positiveInt(text.slice(splitAt + SPLIT_MARK.length));
    const base = parseBaseExpenseKey(text.slice(0, splitAt));
    return seq == null || base == null ? null : { kind: "split", base, seq };
  }
  return parseBaseExpenseKey(text);
}

/** {@link parseExpenseKey}, throwing on text that is not a key. */
export function requireExpenseKey(text: string): ExpenseKey {
  const key = parseExpenseKey(text);
  if (key == null) throw new Error(`not an expense purchase key: «${text}»`);
  return key;
}

/** The key's family, or null when the text is not a key. */
export function expenseKeyKind(text: string): ExpenseKeyKind | null {
  return parseExpenseKey(text)?.kind ?? null;
}

/** A plan's key family (identity, cuota line, retired plan id). */
export function isInstallmentContractKind(kind: ExpenseKeyKind | null): boolean {
  return kind === "installment_h" || kind === "installment_pr" || kind === "installment";
}

/** The plan-identity key without its total; null unless `text` is an `installment-h:` key carrying one. */
export function installmentHKeyWithoutTotal(text: string): string | null {
  const key = parseExpenseKey(text);
  if (key?.kind !== "installment_h" || key.totalMinor == null) return null;
  return buildExpenseKey({ ...key, totalMinor: null });
}

/**
 * Natural receipt identity, `<chain>|<receipt_number>|<YYYY-MM-DD>` — the formula
 * migration 178 backfilled (`groceryReceiptKey178.ts` keeps its own frozen copy).
 */
export function groceryReceiptKey(chain: string, receiptNumber: string, purchasedAt: string): string {
  const day = purchasedAt.slice(0, 10);
  if (!chain || !receiptNumber || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(
      `grocery receipt key needs chain, receipt number and a 'YYYY-MM-DD …' purchase datetime, got ${JSON.stringify({ chain, receiptNumber, purchasedAt })}`
    );
  }
  return `${chain}|${receiptNumber}|${day}`;
}

/** Key of a checking movement with no cartola identity (a daily row, a mail-built row). */
export function checkingMovementPurchaseKey(movementId: number, portion: CheckingPortion = "gastos"): string {
  return buildExpenseKey({ kind: "checking_mv", movementId, portion });
}
