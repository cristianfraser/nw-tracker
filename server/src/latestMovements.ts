/**
 * The home dashboard's «Últimos movimientos» table (`latest_movements` of the page bundle, `dashboardPageBundle.ts`): the
 * newest movements, each on the day it happened. Read from the inputs the flows overview caches —
 * the expense lines the Expenses page builds (`cachedFlowsExpenseLines`) and the income the income
 * page counts (`cachedFlowsIncome`) — so there is no second pipeline.
 *
 * Expense lines: every line the Expenses page lists in «Total» mode, whether it counts toward
 * gastos or not (internal transfers, «no cuenta», deposits, card payments, credit notes and the
 * purchases they annul). A purchase in cuotas shows once, at its whole price on its purchase day
 * (the plan's total line — also a purchase that pays another card's facturado); its cuota lines
 * and the «Por cuota» split lines never show. Payroll deductions are left out.
 *
 * Dates (`movementOn`): a card credit is dated by the day it reached the ledger, never by its
 * printed transaction date, which a bank often sets to the original purchase's day. In order: the
 * day its flow was first seen, else the printed posting date when later than the transaction date,
 * else the statement close (or the transaction date while the close is still ahead: an open
 * facturación's close is a future date). Any other line keeps its purchase day (the movement's day
 * for checking). Nothing after Chile today is listed.
 */
import { conversionRate } from "./conversionRate.js";
import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import type {
  LatestCardPayment,
  LatestIncomeMovement,
  LatestLedgerAccount,
  LatestLedgerMovement,
  LatestMovementCreditKind,
  LatestMovementDirection,
  LatestMovementRow,
  LatestMovementsResponse,
  LineConverted,
  LineUnitValue,
  Money,
} from "nw-tracker-contracts/dto/flows";
import { db } from "./db.js";
import { allAccountsFlowRows, type FlowsApiRow } from "./flowsApi.js";
import { isLedgerAnchorRow } from "./bankRowFacts.js";
import { convertFlow } from "./rates.js";
import { listForeignCheckingAccountIds } from "./checkingCartolaLoaders.js";
import { lineAmount, lineConvertedForWire } from "./lineMoney.js";
import { movementOn } from "./expenseLineDay.js";
import { toWireExpenseLine } from "./wireExpenseLine.js";
import { cardPaymentEvidence, latestCardPayment, loadCardPaymentTransfers, type CardPaymentTransfer } from "./latestCardPayments.js";
import { isPaymentLine } from "./expensePaymentNames.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  compareLatestRowOrderKeys,
  type LatestRowOrderKey,
  type LatestRowRef,
  type LatestRowSources,
} from "./latestMovementOrder.js";
import { latestRowSources } from "./latestMovementTimes.js";
import { transferCounterpartiesByMovementSide } from "./bankTransferNotices.js";
import { checkingMovementShownName, loadDisplayNameContext } from "./expenseDisplayNames.js";
import { textShownName } from "./expenseShownName.js";
import { listCcExpenseBigGroups } from "./ccExpenseBigGroups.js";
import {
  CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG,
  DEPOSITS_CC_EXPENSE_SLUG,
  isInstallmentCuotaZeroLine,
  listCcExpenseCategories,
} from "./ccExpenseCategories.js";
import { isPreTaxExpenseLine, type FlowCcExpenseLineRow } from "./flowsExpenses.js";
import { cachedFlowsExpenseLines, cachedFlowsIncome, type FlowsOverviewIncome } from "./flowsOverview.js";

/** The rows the page bundle lists: the whole window the home tile scrolls through. */
export const LATEST_MOVEMENTS_MAX_LIMIT = 100;

/** A line the Expenses page lists in «Total» mode (counted or not), cuota lines aside. */
export function listedAsLatestMovement(
  line: Pick<FlowCcExpenseLineRow, "source" | "line_role" | "gastos_scope" | "installment_flag" | "nro_cuota_current">
): boolean {
  if (isPreTaxExpenseLine(line)) return false;
  if (line.line_role === "installment_cuota") return false;
  if (line.gastos_scope === "split_only") return false;
  if (isInstallmentCuotaZeroLine(line)) return false;
  return true;
}

/**
 * Which way an expense line's money went. A line filed as a transfer between own accounts or as a
 * deposit into one is neither spending nor money back: neutral. A charge is out. A credit is money
 * in only when the expense pipeline marks it as spending coming back: the annulment of a purchase
 * (`annulment`), a card refund (`card_refund`), a checking credit marked as a refund
 * (`checking_refund`), a nota de crédito paired with its purchase (`matched_nota`) or a credit
 * whose purchase structured state names (`refund_of`: a prepaid plan's credit note). Any other
 * credit moves money or debt between the user's own accounts and cards (a payment line on a card,
 * whose bank debit is the card payment row; an ABONO DE DIVISAS; a traspaso de deuda leg): neutral.
 */
export function expenseLineDirection(
  line: FlowCcExpenseLineRow
): { direction: LatestMovementDirection; credit_kind: LatestMovementCreditKind | null } {
  if (line.category_slug === CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG || line.category_slug === DEPOSITS_CC_EXPENSE_SLUG) {
    return { direction: "neutral", credit_kind: null };
  }
  if (lineAmount(line).value >= 0) return { direction: "out", credit_kind: null };
  if (line.annulment) return { direction: "in", credit_kind: "annulment" };
  if (
    line.card_refund === true ||
    line.checking_refund === true ||
    line.nota_credito_role === "matched_nota" ||
    line.refund_of != null
  ) {
    return { direction: "in", credit_kind: "refund" };
  }
  return { direction: "neutral", credit_kind: null };
}

/** A card paid from a bank account is cash leaving, no new expense; paid with another card, nothing left the user's accounts. */
export function cardPaymentDirection(from: LatestCardPayment["from"]): { direction: LatestMovementDirection; pays_debt: boolean } {
  return from.kind === "account" ? { direction: "out", pays_debt: true } : { direction: "neutral", pays_debt: false };
}

/**
 * An income credit's money: a foreign checking account's credit is in its currency (its pesos and
 * dollars at the day's rate; a dollar one's dollars its own), any other in pesos (its dollars at
 * the day's rate, when the day has one).
 */
function incomeMoney(
  amountClp: number,
  amountUsd: number | null,
  inDollars: boolean,
  key: string,
  native?: { currency: string; amount: number }
): { amount: Money; values: Record<string, LineUnitValue> } {
  if (native != null) {
    const values: Record<string, LineUnitValue> = { clp: { value: amountClp, rate_source: "day" } };
    if (amountUsd != null) values.usd = { value: amountUsd, rate_source: "day" };
    return { amount: { value: native.amount, currency: native.currency }, values };
  }
  if (inDollars) {
    if (amountUsd == null) throw new Error(`latest movements: dollar income ${key} without its dollars`);
    return {
      amount: { value: amountUsd, currency: "usd" },
      values: { clp: { value: amountClp, rate_source: "day" }, usd: { value: amountUsd, rate_source: "native" } },
    };
  }
  const values: Record<string, LineUnitValue> = { clp: { value: amountClp, rate_source: "native" } };
  if (amountUsd != null) values.usd = { value: amountUsd, rate_source: "day" };
  return { amount: { value: amountClp, currency: "clp" }, values };
}

/** An income credit's money in the requested unit: its own amount and `converted`. */
function incomeMoneyIn(
  amountClp: number,
  amountUsd: number | null,
  inDollars: boolean,
  key: string,
  receivedOn: string,
  unit: string,
  native?: { currency: string; amount: number }
): Pick<LatestIncomeMovement, "amount" | "converted"> {
  const m = incomeMoney(amountClp, amountUsd, inDollars, key, native);
  return { amount: m.amount, converted: lineConvertedForWire({ ...m, occurred_on: receivedOn }, unit) };
}

/** A checking credit's payer as the mail names it and the name the row shows (`checkingMovementShownName`). */
export type IncomeCreditNames = (
  movementId: number,
  accountId: number,
  description: string
) => Pick<LatestIncomeMovement, "transfer_counterparty" | "name" | "name_detail" | "link_label">;

function incomeMovements(
  income: FlowsOverviewIncome,
  foreignAccountIds: ReadonlySet<number>,
  unit: string,
  names: IncomeCreditNames | undefined
): { on: string; income: LatestIncomeMovement; id: number; accountId: number | null }[] {
  const out: { on: string; income: LatestIncomeMovement; id: number; accountId: number | null }[] = [];
  for (const l of income.lines) {
    const key = `checking:${l.movement_id}`;
    out.push({
      on: l.received_on,
      id: l.movement_id,
      accountId: l.account_id,
      income: {
        key,
        source: "checking",
        account_label: l.account_label,
        ...incomeMoneyIn(l.amount_clp, l.amount_usd, foreignAccountIds.has(l.account_id), key, l.received_on, unit, l.native),
        income_kind: income.income_kind_by_movement_id[l.movement_id] ?? null,
        ...(names ? names(l.movement_id, l.account_id, l.description) : { name: textShownName(l.description) }),
      },
    });
  }
  for (const m of income.manual) {
    out.push({
      on: m.received_on,
      id: m.id,
      accountId: null,
      income: {
        key: `manual:${m.id}`,
        source: "manual",
        account_label: null,
        name: textShownName(manualIncomeName(m)),
        ...incomeMoneyIn(m.amount_clp, m.amount_usd, false, `manual:${m.id}`, m.received_on, unit),
        income_kind: null,
      },
    });
  }
  return out;
}

/** A hand-entered income's name: its source, else its note (an entry has one or the other). */
function manualIncomeName(m: { id: number; source: string | null; note: string | null }): string {
  const name = m.source?.trim() || m.note?.trim();
  if (!name) throw new Error(`manual income ${m.id} has neither a source nor a note`);
  return name;
}

/** A listed row in its final place, with what put it there (`latestMovementOrderLog.ts` records these). */
export type LatestKeyedRow = {
  row: LatestMovementRow;
  key: LatestRowOrderKey;
  /** The last tie-break (a row's id order). */
  tie: number;
};

export function latestMovementRows(
  ...args: Parameters<typeof latestMovementRowsKeyed>
): LatestMovementRow[] {
  return latestMovementRowsKeyed(...args).map((r) => r.row);
}

/** {@link latestMovementRows} with each row's order key, in the same order. */
export function latestMovementRowsKeyed(
  lines: readonly FlowCcExpenseLineRow[],
  income: FlowsOverviewIncome,
  knownCategories: ReadonlySet<string>,
  limit: number,
  todayYmd: string,
  /** The foreign checking accounts (`listForeignCheckingAccountIds`): their income is in their currency. */
  foreignAccountIds: ReadonlySet<number>,
  /** The card payments (`loadCardPaymentTransfers`): each one row, its evidence lines folded in. */
  cardPayments: readonly CardPaymentTransfer[] = [],
  /** The display unit every row's `converted` is in. */
  unit: string = "clp",
  /** Each checking credit's payer and shown name; none = the bank's description alone. */
  incomeNames?: IncomeCreditNames,
  /** The rows' write stamps and flows (`latestMovementOrder.ts`); none = by day, then id. */
  sources?: LatestRowSources,
  /**
   * Every ledger movement as the flows table draws it (`allAccountsFlowRows`, `listedLedgerMovements`):
   * each one whose flow no expense line, income credit or card payment owns becomes a `movement` row.
   * Needs `sources` (a movement row is told apart by its flow).
   */
  ledgerRows: readonly FlowsApiRow[] = []
): LatestKeyedRow[] {
  type Ranked = { row: LatestMovementRow; ref: LatestRowRef; tie: number };
  const ranked: Ranked[] = [];
  const evidence = cardPaymentEvidence(cardPayments, lines, (l) => isPaymentLine(l as never));
  const evidenceIdx = new Set([...evidence.values()].flat());
  for (const t of cardPayments) {
    if (t.occurred_on > todayYmd) continue;
    const ownIdx = evidence.get(t.movement_id)!;
    const own = ownIdx.map((i) => toWireExpenseLine(lines[i]!, unit));
    const payment = latestCardPayment(t, own, unit, ownIdx.map((i) => lines[i]!));
    ranked.push({
      row: {
        kind: "card_payment",
        on: t.occurred_on,
        payment,
        ...cardPaymentDirection(payment.from),
        neutral_tone: null,
        credit_kind: null,
        arrival_key: payment.key,
      },
      // The money left the paying account: its transfer mail names that side.
      ref: { kind: "movement", movementId: t.movement_id, accountId: t.from_account_id },
      tie: t.movement_id * 1000,
    });
  }
  for (const [i, line] of lines.entries()) {
    if (evidenceIdx.has(i)) continue;
    if (!listedAsLatestMovement(line)) continue;
    const on = movementOn(line, todayYmd);
    if (on > todayYmd) continue;
    ranked.push({
      row: { kind: "expense", on, line: toWireExpenseLine(line, unit), ...expenseLineDirection(line), neutral_tone: null, pays_debt: false, arrival_key: `line:${line.source}-${line.statement_line_id}-${line.purchase_key}` },
      ref: { kind: "line", line },
      tie: line.statement_line_id * 1000 + (line.piece_seq ?? 0),
    });
  }
  for (const m of incomeMovements(income, foreignAccountIds, unit, incomeNames)) {
    if (m.on > todayYmd) continue;
    ranked.push({
      row: { kind: "income", on: m.on, income: m.income, direction: "in", neutral_tone: null, credit_kind: null, pays_debt: false, arrival_key: m.income.key },
      ref: m.accountId != null ? { kind: "movement", movementId: m.id, accountId: m.accountId } : { kind: "none" },
      tie: m.id * 1000,
    });
  }
  if (ledgerRows.length > 0) {
    if (!sources) throw new Error("latest movements: ledger movements need the rows' flows");
    // A flow another row already shows (any expense line, listed or not: a cuota's plan, a checking
    // debit; an income credit; a card payment) is never a movement row too.
    const owned = new Set<number>();
    const ownedRefs: LatestRowRef[] = [...lines.map((line): LatestRowRef => ({ kind: "line", line })), ...ranked.map((r) => r.ref)];
    for (const f of sources.flows(ownedRefs)) if (f != null) owned.add(f);
    const refs = ledgerRows.map((r): LatestRowRef => ({ kind: "movement", movementId: r.id, accountId: r.account_id }));
    const flows = sources.flows(refs);
    for (const [i, r] of ledgerRows.entries()) {
      const flowId = flows[i];
      if (flowId == null) throw new Error(`latest movements: movement ${r.id} has no flow`);
      if (owned.has(flowId) || r.occurred_on > todayYmd) continue;
      ranked.push({
        row: { kind: "movement", on: r.occurred_on, movement: ledgerMovement(r, unit), ...ledgerMovementDirection(r), credit_kind: null, pays_debt: false, arrival_key: `movement:${r.id}` },
        ref: refs[i]!,
        tie: r.id * 1000,
      });
    }
  }
  // Newest first seen on top (`latestMovementOrder.ts`); rows with no write stamp follow, by day.
  const stamps = sources ? sources.stamps(ranked.map((r) => r.ref)) : ranked.map(() => null);
  const keyed = ranked.map((r, i) => {
    const stamp = stamps[i];
    const key: LatestRowOrderKey = stamp ? { stamped: true, atMs: stamp.atMs, seq: stamp.seq } : { stamped: false, on: r.row.on };
    return { ...r, key };
  });
  keyed.sort((a, b) => compareLatestRowOrderKeys(a.key, b.key) || b.tie - a.tie);
  const shownRows = keyed.slice(0, limit);
  // A row is the same row for as long as its flow lives (a re-import, a cartola replacing the daily
  // row, a payment conversion keep it).
  const flows = sources ? sources.flows(shownRows.map((r) => r.ref)) : [];
  const rows = shownRows.map((r, i): LatestKeyedRow => {
    const flowId = flows[i];
    return {
      row: flowId == null ? r.row : { ...r.row, arrival_key: `flow:${flowId}` },
      key: r.key,
      tie: r.tie,
    };
  });
  for (const { row: r } of rows) {
    if (r.kind === "expense" && !knownCategories.has(r.line.category_slug)) {
      throw new Error(
        `latest movements: line ${r.line.source}:${r.line.statement_line_id} has unknown category ${r.line.category_slug}`
      );
    }
  }
  return rows;
}

/**
 * The ledger movements «Últimos movimientos» may list: every movement of every account, a transfer
 * once from its origin (`allAccountsFlowRows`), less the rows that are no money moving — a cash
 * ledger's opening anchor, and a mortgage cuota's or prepago's ledger legs (`loan_payments`: the
 * loan's balance and the property's equity mark; the cash left as the card or checking line that
 * paid it, listed as an expense).
 */
export function listedLedgerMovements(): FlowsApiRow[] {
  const loanLegs = new Set(
    (db.prepare(`SELECT movement_id FROM loan_payments`).all() as { movement_id: number }[]).map((r) => r.movement_id)
  );
  return allAccountsFlowRows().filter((r) => !loanLegs.has(r.id) && !isLedgerAnchorRow(r.id));
}

/** The kinds where money came back to an own account from something sold: a neutral row drawn green. */
const SALE_FLOW_KINDS: ReadonlySet<string> = new Set(["stock_sell", "option_sell_open", "option_sell_close"]);
/** Single-leg kinds that move no money in or out of what the user holds. */
const NEUTRAL_SINGLE_LEG_KINDS: ReadonlySet<string> = new Set(["stock_split", "fx_purchase", "fx_exchange", "afp_fund_switch"]);

/**
 * Which way a ledger movement's money went. Between two own accounts nothing came or went: neutral,
 * except a dividend (money in from a holding) and a sale (neutral, drawn green: cash back from
 * something sold). A single-leg movement is in or out by its own direction (a pension credit, an
 * outside deposit, interest, a fee), a split or a conversion neutral.
 */
export function ledgerMovementDirection(
  r: Pick<FlowsApiRow, "id" | "internal" | "flow_kind" | "money_direction">
): { direction: LatestMovementDirection; neutral_tone: "in" | null } {
  const kind = r.flow_kind ?? "";
  if (r.internal) {
    if (kind === "dividend_payout") return { direction: "in", neutral_tone: null };
    return { direction: "neutral", neutral_tone: SALE_FLOW_KINDS.has(kind) ? "in" : null };
  }
  if (NEUTRAL_SINGLE_LEG_KINDS.has(kind) || r.money_direction == null) return { direction: "neutral", neutral_tone: null };
  return { direction: r.money_direction, neutral_tone: null };
}

function ledgerAccount(id: number, name: string, bucket: string | null): LatestLedgerAccount {
  return { id, name, bucket_slug: bucket };
}

/** A ledger movement's money in the display unit: none when already in it, its own other leg when that is, else at its day's rate. */
function ledgerMovementConverted(r: FlowsApiRow, unit: string): LineConverted | null {
  if (r.currency === unit) return null;
  if (r.counter_currency === unit && r.counter_amount != null) {
    return { value: Math.abs(r.counter_amount), currency: unit, rate_source: "native" };
  }
  return { value: convertFlow(Math.abs(r.amount), r.currency, unit, r.occurred_on), currency: unit, rate_source: "day" };
}

function ledgerMovement(r: FlowsApiRow, unit: string): LatestLedgerMovement {
  const self = ledgerAccount(r.account_id, r.account_name, r.bucket_slug);
  let from: LatestLedgerAccount | null = null;
  let to = self;
  if (r.internal) {
    if (r.counterpart_account_id == null || r.counterpart_account_name == null) {
      throw new Error(`latest movements: transfer ${r.id} without its target`);
    }
    from = self;
    to = ledgerAccount(r.counterpart_account_id, r.counterpart_account_name, r.counterpart_bucket_slug);
  }
  const units = r.units_delta != null && r.units_delta !== 0 ? Math.abs(r.units_delta) : null;
  return {
    key: `movement:${r.id}`,
    movement_id: r.id,
    flow_type: r.flow_type,
    flow_type_name: r.flow_type_name,
    flow_kind: r.flow_kind,
    from,
    to,
    amount: { value: Math.abs(r.amount), currency: r.currency },
    counter_amount: r.counter_amount != null && r.counter_currency != null ? { value: Math.abs(r.counter_amount), currency: r.counter_currency } : null,
    converted: ledgerMovementConverted(r, unit),
    units_delta: units,
    counter_units_delta: r.counter_units_delta != null && r.counter_units_delta !== 0 ? Math.abs(r.counter_units_delta) : null,
    unit_price: units != null && r.amount !== 0 ? { value: Math.abs(r.amount) / units, currency: r.currency } : null,
    rate:
      r.counter_amount != null && r.counter_currency != null
        ? conversionRate(
            { amount: r.amount, currency: r.currency },
            { amount: r.counter_amount, currency: r.counter_currency },
            `latest movements: movement ${r.id}`
          )
        : null,
    name: r.name,
    ...(r.name_detail ? { name_detail: r.name_detail } : {}),
  };
}

/** The live names of checking credits: their mail's counterparty, through the vendor catalog. */
function checkingCreditNames(): IncomeCreditNames {
  const counterparties = transferCounterpartiesByMovementSide();
  const ctx = loadDisplayNameContext([]);
  return (movementId, accountId, description) => {
    const counterparty = counterparties.get(`${movementId}|${accountId}`);
    return {
      ...(counterparty ? { transfer_counterparty: counterparty } : {}),
      ...checkingMovementShownName(description, accountId, counterparty, ctx, `income credit ${movementId}`),
    };
  };
}

/**
 * The newest `limit` rows, and whether the list goes on: a row past them, inside the list's
 * window (`LATEST_MOVEMENTS_MAX_LIMIT`). `ranked` is the list built one row longer than `limit`.
 * The client grows `limit` as its end scrolls into view; the order is prefix-stable (a longer list
 * only adds older rows after the shorter one's), so the rows on screen never reorder as it grows.
 */
export function latestMovementsWindow<T>(ranked: readonly T[], limit: number): { rows: T[]; has_more: boolean } {
  if (limit > LATEST_MOVEMENTS_MAX_LIMIT) throw new Error(`latest movements: limit ${limit} past ${LATEST_MOVEMENTS_MAX_LIMIT}`);
  return { rows: ranked.slice(0, limit), has_more: limit < LATEST_MOVEMENTS_MAX_LIMIT && ranked.length > limit };
}

/** The inputs of the list, gathered once for the response and the order log. */
function keyedLatestRows(limit: number, unit: string): { keyed: LatestKeyedRow[]; categories: ReturnType<typeof listCcExpenseCategories> } {
  const categories = listCcExpenseCategories();
  const keyed = latestMovementRowsKeyed(
    cachedFlowsExpenseLines(),
    cachedFlowsIncome(),
    new Set(categories.map((c) => c.slug)),
    limit,
    chileCalendarTodayYmd(),
    new Set(listForeignCheckingAccountIds()),
    loadCardPaymentTransfers(),
    unit,
    checkingCreditNames(),
    latestRowSources(),
    listedLedgerMovements()
  );
  return { keyed, categories };
}

/** The response for `limit` rows and the keyed rows it was built from (the served order). */
export function buildLatestMovementsWithOrder(
  limit: number,
  unit: string = "clp"
): { response: LatestMovementsResponse; keyed: LatestKeyedRow[] } {
  const { keyed, categories } = keyedLatestRows(limit + 1, unit);
  const window = latestMovementsWindow(keyed, limit);
  return {
    response: {
      schema_version: DTO_SCHEMA_VERSIONS.latest_movements,
      rows: window.rows.map((r) => r.row),
      has_more: window.has_more,
      categories,
      big_groups: listCcExpenseBigGroups(),
    },
    keyed: window.rows,
  };
}

export function buildLatestMovements(limit: number, unit: string = "clp"): LatestMovementsResponse {
  return buildLatestMovementsWithOrder(limit, unit).response;
}

/** The order of the newest `limit` rows (what the order log records), without the response. */
export function buildLatestMovementsOrder(limit: number): LatestKeyedRow[] {
  return keyedLatestRows(limit, "clp").keyed;
}
