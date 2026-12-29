/**
 * The expense line every gastos builder passes along, its draft, and the DTOs its fields carry.
 * Types only: the builders live in `flowsExpenses.ts` and the modules that fill each field.
 */
import type { CardLineKind } from "nw-tracker-contracts";
import type {
  ExpenseLinePaymentName,
  LineRateSource,
  LineUnitValue,
  Money,
} from "nw-tracker-contracts/dto/flows";
import type { TransferCounterpartyDto } from "./bankTransferNotices.js";
import type { CcCuotaPurchaseKind } from "./ccCuotaPurchaseKinds.js";
import type { ParsedDepositMatchSegment } from "./ccExpenseDepositMatchNotes.js";
import type { CcExpenseGastosScope, CcExpenseLineRole } from "./ccExpensePeriodMonth.js";
import type { CategoryRuleLink } from "./expenseCategoryRules.js";
import type { PaymentReceiptDto } from "./paymentProcessorReceipts.js";

/**
 * Where an expense line came from, as data the client words and draws (an icon per kind, a tooltip
 * with the account): `card` = a card statement / feed line, `checking` = a bank account movement,
 * `manual` = a hand-entered expense, `payslip` = a payroll deduction.
 */
export type ExpenseLineOrigin = {
  kind: "card" | "checking" | "manual" | "payslip";
  /** The account's name (card master or bank account); null for manual / payslip lines. */
  account_name: string | null;
  /** The plastic that made the charge (card lines): the line's origin card, else the master's. */
  card_last4: string | null;
  /** The plastic is the additional cardholder's (`additionalCardLast4s`); `card_last4` is null while no document names it. */
  additional: boolean;
};

export type ExpenseLinkLabel = {
  /** «→» paid to, «≈» an inferred link, «←» received from, «⇄» between own products. */
  arrow: "→" | "≈" | "←" | "⇄";
  text: string;
  /** A stay's nights (lodging receipts); the client words it. */
  nights: number | null;
  /** A ticket's event day (ISO), when the label is the event. */
  event_on?: string;
  /** Show it on the row beside the merchant (false when the merchant already says it). */
  inline: boolean;
};

/**
 * The line's link as a category rule sees it: a receipt's store (by brand), an App Store app, or a
 * transfer's recipient (by RUT, else by name). `specific_default`: whether a category change writes
 * the specific rule unless the user says otherwise — off for food delivery (the restaurant does not
 * change what the platform is), on for everything else.
 */
export type CategoryRuleLinkDto = CategoryRuleLink & { label: string; specific_default: boolean };

/** A purchase a person said a refund pays back, and how much of the refund goes to it. */
export type RefundedPurchaseRef = NonNullable<FlowCcExpenseLineRow["refund_of"]> & {
  flow_id: number;
  /** In the refund's currency. */
  amount: Money;
  /** The person said how much; else the app dealt it. */
  stated?: true;
};

export type NotaDeCreditoRole =
  | "annulled_purchase"
  | "matched_nota"
  | "unmatched_nota";

/** Priority for conflict resolution when the same (purchase_key, deposit_movement_id) pair is
 *  written by more than one path: manual (user-curated) > auto (real checking/CC match). */
export type ExpenseDepositLinkSource = "auto" | "manual";

export type ExpenseDepositLinkDto = {
  deposit_movement_id: number;
  payment_clp: number;
  amortization_clp: number;
  carrying_clp: number;
  depto_cuota: string | null;
  depto_occurred_on: string | null;
  link_source: ExpenseDepositLinkSource;
};

export type FlowCcExpenseLineSource = "cc" | "checking" | "manual" | "payslip";



export type FlowCcExpenseLineRow = {

  source: FlowCcExpenseLineSource;

  /**
   * A plan's own line (a negative id: its cuotas, its «Total» row): the plan, and who owns it —
   * `manual` (hand-entered or converted from a card line: count editable, deletable) or
   * `statement` (the statements print it).
   */
  installment_purchase_id?: number;

  installment_source?: "manual" | "feed" | "statement";

  /**
   * The flow the line is (F9 step 3; `withExpenseLineFlowIds`): what an assignment hangs off. The
   * client still names a line by `purchase_key` until wave 4.
   */
  flow_id?: number;

  /** CC statement line id or checking movement id. */

  statement_line_id: number;

  account_id: number;

  /** Calendar month bucket for gastos (YYYY-MM). */

  expense_month: string;

  /**
   * Facturación month for CC lines (`facturacionMonthByStatementDate` — the facturado sums' rule,
   * so the facturación modal lists exactly the lines they count); same as expense_month for
   * checking.
   */

  billing_month: string;

  /**
   * The card whose facturación `billing_month` is, when not the line's own: a financed purchase's
   * «Por cuota» slice is billed by the card that financed it (`ccFacturadoFinancingProjectionLines`).
   */
  billing_account_id?: number;

  /** CC lines: on a web-paste / card-feed statement — the only lines the facturación modal can delete. */

  web_paste?: boolean;

  /** Statement close (CC) or movement date (checking), ISO. */

  occurred_on: string;

  /** Purchase / transaction date (ISO). */

  purchase_on: string | null;

  /**
   * CC lines: the posting date the source printed (ISO), when it printed one; null otherwise.
   * A card credit often carries the original purchase's date as its transaction date.
   */
  posting_on?: string | null;

  /**
   * CC lines: the Chile day the line's flow first reached the ledger (`flow_first_seen`,
   * migration 310; null for lines first seen before it). Survives re-imports: it is the flow's.
   */
  first_seen_on?: string | null;

  /** Raw statement close (DD/MM/YYYY); empty for checking. */

  statement_date: string;

  amount_clp: number;

  /** Original USD when the charge is on a USD statement (or USD-only line). */
  amount_usd: number | null;

  /** USD for gastos display: native USD or CLP ÷ FX on purchase / movement date. */
  amount_usd_at_expense: number | null;

  /**
   * The line's money (`lineMoney.ts`): `amount` in the currency the line happened in, `values` its
   * value in each display unit with how it was reached. Set by the «line money» step.
   */
  amount?: Money;
  values?: Record<string, LineUnitValue>;
  /** Builder hint for the «line money» step: how a card dollar line's pesos were reached. */
  clp_rate_source?: LineRateSource;

  /**
   * Card lines: the line in its card's billing frame (`cardBillingCurrency`) as the facturación
   * counts it — its own amount when it is in the frame currency, a foreign amount at its
   * facturación's rate. Set by the statement-line builder (and its pieces); the «card billing
   * values» step sets it on every other card line (plan-ledger lines, in the plan tables' storage
   * currency) and checks it. `amount_clp` stays the line's pesos (gastos, peso documents).
   */
  billing_value?: Money;
  /**
   * Builder hint for the «line money» step, set only on a card whose frame is not pesos: how
   * `billing_value` was reached. The line's value in its frame unit is then `billing_value` (what the
   * facturación sums), not its own money converted at the day's rate.
   */
  billing_rate_source?: LineRateSource;

  /**
   * Card installment lines: the plan's total in the card's frame, from `installment_total_clp` (the
   * plan tables' storage). Set by the «card billing values» step.
   */
  installment_total?: Money | null;

  /**
   * A dollar statement line's amount in the charge's own currency, as printed («monto moneda
   * origen»): what a receipt abroad states. Absent on peso lines.
   */
  amount_orig?: number | null;

  /** `amount_orig`'s currency when the import labeled it by value (pesos, dollars); null for any other. */
  amount_orig_currency?: "clp" | "usd" | null; // convention-ok: the statement prints an origin amount only on dollar statements, labeled pesos or dollars

  merchant: string | null;

  merchant_key: string;

  category_slug: string;

  category_unique: boolean;

  /**
   * Only the bank's name for the charge decided the line's category (a merchant rule, or «sin
   * categoría» by default): a document naming the real vendor may place it instead
   * (`withSubscriptionCategory`). Dropped from the finalized lines.
   */
  category_from_bank_name?: true;

  /**
   * Card statement lines: the line's stored kind (`cc_statement_lines.kind`, `cards/lineKinds.ts`),
   * which the refund and financing stamps read. Dropped from the finalized lines
   * ({@link markFinancingCostLines}, the last step).
   */
  cc_line_kind?: CardLineKind;

  installment_flag: number;

  nro_cuota_current: number | null;

  nro_cuota_total: number | null;

  /** Calendar month of purchase (YYYY-MM). */
  purchase_month: string;

  line_role: CcExpenseLineRole;

  /** Ledger total_amount for installment lines (disambiguates same-identity purchase_keys). */
  installment_total_clp?: number | null;

  /** Installment-mode scope override (facturado-financing projection); default `both`. */
  gastos_scope?: CcExpenseGastosScope;

  /** Set when a NOTA DE CREDITO annuls or adjusts prior card charges. */
  nota_credito_role?: NotaDeCreditoRole;

  /** Statement line id used for category / unique PATCH (installment purchase totals). */
  category_statement_line_id?: number | null;

  /** Stable purchase identity (cuota, one-shot, synthetic total). */
  purchase_key: string;

  /** User note for this purchase (shared across cuotas / synthetic total). */
  purchase_notes: string;

  /** Optional big expense group (trip, remodeling, etc.). */
  big_group_slug: string | null;

  /** Display label for origin column (card last4 or account name). */
  origin_label: string;

  /** Where the line came from, as data (kind, account, plastic); the client draws and words it. */
  origin: ExpenseLineOrigin;

  /** The merchant as the row shows it, when it differs from the bank's (`expenseDisplayNames.ts`). */
  display_merchant?: string;

  /**
   * The line is a card payment, named by what it paid (server-built from the payment records, never
   * the bank's text; the client words it): a charge or cuota plan that paid another card's facturado
   * (`pays_card`), the payment line on the card a facturado payment paid (`paid_by_card`), or a card
   * payment line whose money came from a bank account (`paid_from_account`). Replaces the shown
   * merchant; the bank's text stays in `merchant`.
   */
  payment_name?: ExpenseLinePaymentName;
  /** The payment processor whose prefix `display_merchant` dropped («Mercado Pago», «PayU»…). */
  merchant_processor?: string;

  /** The short label of what the line is linked to (receipt payee, app, transfer counterparty). */
  link_label?: ExpenseLinkLabel;

  /** What a specific category rule for this line is keyed on, with its «Específico» default. */
  category_link?: CategoryRuleLinkDto;

  /** A specific rule (vendor + this link) decided the category. */
  category_specific?: true;

  /** The vendor whose general rule a category change on this line writes; absent when it writes none. */
  category_vendor?: string;

  /** Only its vendor's general rule, or having none, decided the category. */
  category_by_rule?: true;

  /** A cut branch that could be several places: the user picks one (`key`: the folded name). */
  branch_choices?: { key: string; options: string[] };

  /** Physical card that made the charge (CLP statement line); null = primary / unknown. */
  origin_card_last4: string | null;

  /** Statement billing card (`cc_statements.card_last4`); null for checking / synthetic lines. */
  primary_card_last4: string | null;

  /** Linked net-worth deposits (investment capital + mortgage amortization splits). */
  expense_deposit_links?: ExpenseDepositLinkDto[];

  /** The deposits the gastos matcher paired this checking outflow with; absent when unmatched. */
  deposit_match?: ParsedDepositMatchSegment[];

  /**
   * The card feed typed this one-shot line as a purchase in cuotas whose count is not known yet
   * (`ccFeedCuotaPurchases.ts`) — the card page asks for the count to turn it into its plan.
   */
  cuota_purchase_kind?: CcCuotaPurchaseKind;
  /** Checking lines: who the transfer went to, as Santander's mail states it. */
  transfer_counterparty?: TransferCounterpartyDto;
  /** A checking credit marked as a refund (`checkingExpenseRefunds.ts`): a negative line in its category. */
  checking_refund?: true;
  /**
   * A card credit no purchase annuls (a merchant refund, a nota de crédito without its purchase;
   * never a payment, an ABONO DE DIVISAS or a traspaso de deuda): a negative line in its category
   * ({@link markCardRefunds}).
   */
  card_refund?: true;
  /**
   * The purchase of a card purchase the bank annulled before billing it (`cc_annulled_purchases`,
   * {@link annulledPurchaseLineDrafts}): on its own day, under the key its bucket line carried.
   */
  annulled?: { annulled_purchase_id: number; annulled_on: string; basis: "feed_drop" | "cupo_gap" | "statement_close" | "manual" };
  /** The annulment of that purchase: a refund of the same amount on the day the bank dropped it. */
  annulment?: { annulled_purchase_id: number; purchase_date: string };
  /**
   * Server-only, until the «refund links» step: the line of the purchase this refund refunds, known
   * from structured state (a plan's prepayment credit, an annulment, a paired nota). Never sent.
   */
  refund_of_line_id?: number;
  /** The purchase this refund refunds, as its line finally reads (set by the «refund links» step). */
  refund_of?: {
    line_id: number;
    purchase_key: string;
    purchase_date: string;
    merchant: string | null;
    display_merchant?: string;
    payment_name?: ExpenseLinePaymentName;
    link_label?: ExpenseLinkLabel;
    payment_receipt?: PaymentReceiptDto;
    /** The user named the purchase (`card_refund_links`): the row may undo it. */
    manual?: true;
  };
  /**
   * The one purchase a card credit with no purchase most likely refunds (`cardRefundLinks.ts`: the
   * only candidate whose merchant is the credit's): the row offers it for one confirm.
   */
  refund_suggestion?: {
    flow_id: number;
    purchase_date: string;
    amount: Money;
    merchant: string | null;
    display_merchant?: string;
    payment_name?: ExpenseLinePaymentName;
  };
  /** The row may name the purchases this refund pays back, or undo it (server line shapes). */
  can_link_refund?: boolean;
  /** A purchase this refund was linked to is no line any more, or nothing is left to pay back of it (`refundPlacement.ts`). */
  refund_link_broken?: true;
  /** A linked refund filed outside spending («no cuenta»): its links do not count until it is filed back. */
  refund_links_paused?: true;
  /** A refund: the purchases a person said it pays back, and how much of each. */
  refund_purchases?: RefundedPurchaseRef[];
  /** A linked refund's part, counted where its purchase is (or, `rest`, what stays in its own month): when the money came and the whole refund. */
  refund_part?: { seq: number; received_on: string; whole: Money; rest?: true };
  /** Its category is its purchase's, whatever was filed on the refund. */
  category_from_purchase?: true;
  /** A purchase refunds pay back: each one's day and part, and whether nothing is left of its cost. */
  refunded?: { refunds: { received_on: string; amount: Money }[]; whole: boolean };
  /** Server-only: a linked refund's lines as spending counts them (`spendingLines`). Never sent. */
  spending_lines?: FlowCcExpenseLineRow[];
  /** Server-only, on those: the line it counts with, and its share of what that line is worth. Never sent. */
  share_of?: { line: FlowCcExpenseLineRow; factor: number };
  /** Server-only, on a financed purchase's «Por cuota» slices: the key of the purchase they slice. Never sent. */
  slice_of_purchase_key?: string;
  /**
   * A card line the bank charged as the cost of financing (section 3: intereses, comisiones,
   * impuestos, administración) — the lines the card's P/L counts ({@link markFinancingCostLines}).
   * The facturación modal lists them under «Coste financiero», never under Gastos.
   */
  is_financing_cost?: true;
  /**
   * A deduction taken from a payslip before the pay reached the account (health, the AFP
   * commission, income tax withheld, the USD contract's transfer fee; {@link isPreTaxExpenseLine}).
   * The Expenses page tracks spending from net pay and leaves these out unless asked; the flows
   * overview counts them.
   */
  pre_tax?: true;
  /** The payment processor's receipt for this charge: who it paid, for what (`paymentProcessorReceipts.ts`). */
  payment_receipt?: PaymentReceiptDto;
  /**
   * The automatic declared payment (`recurring_payments`) a card charge fits by name, day and amount:
   * a pending listing the bank names otherwise («CONVENIO P.A.T.» for the car insurance).
   */
  recurring_payment?: { id: number; name: string; patterns: string[] };
  /** One piece of a line split into pieces (`flow_parts.seq`). */
  piece_seq?: number;
  /** What a line's pieces leave of it: the line's own expense, on its own day. */
  pieces_remainder?: true;
  /** The line's shape and row capabilities (`expenseLineShapes.ts`, the last step). */
  abono?: boolean;
  pending_classification?: boolean;
  can_delete?: boolean;
  can_make_installment?: boolean;
  can_edit_installment?: boolean;
  can_annul?: boolean;
  can_edit_pieces?: boolean;

};

/**
 * The fields a step of the expense-line pipeline sets (`EXPENSE_LINE_STEPS` in `flowsExpenses.ts`),
 * none of them on a draft: each stage type below adds the fields of the step that produces it, so a
 * step typed on its stage cannot read a field only a later step sets. The builders may state
 * `amount`, `card_refund`, `refund_of_line_id`, `checking_refund`, `pre_tax` and the rest of the
 * line on the draft itself.
 */
type ExpenseLineStepField =
  | "purchase_key"
  | "purchase_notes"
  | "big_group_slug"
  | "origin_label"
  | "origin"
  | "nota_credito_role"
  | "piece_seq"
  | "pieces_remainder"
  | "installment_purchase_id"
  | "installment_source"
  | "expense_deposit_links"
  | "transfer_counterparty"
  | "payment_receipt"
  | "recurring_payment"
  | "display_merchant"
  | "merchant_processor"
  | "link_label"
  | "category_link"
  | "branch_choices"
  | "payment_name"
  | "category_specific"
  | "category_vendor"
  | "category_by_rule"
  | "gastos_scope"
  | "refund_of"
  | "billing_account_id"
  | "is_financing_cost"
  | "flow_id"
  | "values"
  | "installment_total"
  | "refund_suggestion"
  | "refund_link_broken"
  | "refund_links_paused"
  | "refund_purchases"
  | "refund_part"
  | "category_from_purchase"
  | "refunded"
  | "spending_lines"
  | "share_of"
  | "slice_of_purchase_key"
  | ExpenseLineShapeField;

/** The fields the last step («line shapes», `expenseLineShapes.ts`) sets. */
type ExpenseLineShapeField =
  | "abono"
  | "pending_classification"
  | "can_delete"
  | "can_make_installment"
  | "can_edit_installment"
  | "can_annul"
  | "can_edit_pieces"
  | "can_link_refund";

/** The fields of the finished line a stage adds. */
type Adds<K extends keyof FlowCcExpenseLineRow> = Pick<FlowCcExpenseLineRow, K>;

/** Stage 0, what the line builders return: the line without any step's field. */
export type FlowCcExpenseLineRowDraft = Omit<FlowCcExpenseLineRow, ExpenseLineStepField> & {
  /** Checking-only: distinct purchase_key for deposit-paired portion of a movement. */
  checking_purchase_portion?: "deposit";
  /** Ephemeral auto-match note merged into purchase_notes at enrich time. */
  auto_deposit_match_note?: string;
  /** Appended to the computed purchase_key for split sub-lines (ensures uniqueness in dedupe/notes). */
  split_purchase_key_suffix?: string;
  /**
   * The plan's own key, set by the builder of a plan's rows when it knows the plan
   * (`planPurchaseKey`): its purchase_key, whatever the line's facts would key.
   */
  plan_purchase_key?: string;
};

// The stages of the expense-line pipeline, in its order: each is the line after the step it names.

/** «nota de crédito pairing»: a nota and the purchase it annuls know their role. */
export type ExpenseLineNotaPaired = FlowCcExpenseLineRowDraft & Adds<"nota_credito_role">;
/** «line pieces»: a line broken into pieces is its pieces and what they leave of it. */
export type ExpenseLinePieced = ExpenseLineNotaPaired & Adds<"piece_seq" | "pieces_remainder">;
/** «purchase notes»: the line's purchase key (the draft's key hints folded in) and its note. */
export type ExpenseLineKeyed = Omit<
  ExpenseLinePieced,
  "auto_deposit_match_note" | "split_purchase_key_suffix" | "plan_purchase_key"
> &
  Adds<"purchase_key" | "purchase_notes">;
/** «big groups». */
export type ExpenseLineGrouped = ExpenseLineKeyed & Adds<"big_group_slug">;
/** «origin labels»: every required field of the line is set from here on. */
export type ExpenseLineOriginated = ExpenseLineGrouped & Adds<"origin_label" | "origin">;
/** «installment plans»: a plan's own line names its plan. */
export type ExpenseLinePlanned = ExpenseLineOriginated & Adds<"installment_purchase_id" | "installment_source">;
/** «expense deposit links». */
export type ExpenseLineDepositLinked = ExpenseLinePlanned & Adds<"expense_deposit_links">;
/** «transfer counterparties». */
export type ExpenseLineCounterparted = ExpenseLineDepositLinked & Adds<"transfer_counterparty">;
/** «payment receipts». */
export type ExpenseLineReceipted = ExpenseLineCounterparted & Adds<"payment_receipt">;
/** «recurring payment names» (the «subscription category» step after it adds no field). */
export type ExpenseLineRecurring = ExpenseLineReceipted & Adds<"recurring_payment">;
/** «display names». */
export type ExpenseLineNamed = ExpenseLineRecurring &
  Adds<"display_merchant" | "merchant_processor" | "link_label" | "category_link" | "branch_choices">;
/** «payment names». */
export type ExpenseLinePaymentNamed = ExpenseLineNamed & Adds<"payment_name">;
/** «specific category rules». */
export type ExpenseLineRuled = ExpenseLinePaymentNamed & Adds<"category_specific" | "category_vendor" | "category_by_rule">;
/** «plan prepayment refunds»: a prepaid plan's credit counts in «Total» only. */
export type ExpenseLineScoped = ExpenseLineRuled & Adds<"gastos_scope">;
/** «refund links»: a refund carries its purchase as the purchase finally reads. */
export type ExpenseLineRefundLinked = ExpenseLineScoped & Adds<"refund_of">;
/** «facturado financing projection»: a financed purchase's slices name the card that bills them. */
export type ExpenseLineProjected = ExpenseLineRefundLinked & Adds<"billing_account_id" | "slice_of_purchase_key">;
/** «financing cost lines». */
export type ExpenseLineCosted = ExpenseLineProjected & Adds<"is_financing_cost">;
/** «flow ids». */
export type ExpenseLineWithFlow = ExpenseLineCosted & Adds<"flow_id">;
/** «line money»: every line has its money. */
export type ExpenseLineWithMoney = ExpenseLineWithFlow & Required<Adds<"amount" | "values">>;
/** «card billing values»: every card line states its value in its card's frame. */
export type ExpenseLineBilled = ExpenseLineWithMoney & Adds<"installment_total">;
/** «line shapes». */
export type ExpenseLineShaped = ExpenseLineBilled & Adds<ExpenseLineShapeField>;
/** «refund purchases», the last step: the finished line ({@link FlowCcExpenseLineRow} with its money). */
export type ExpenseLineFinished = ExpenseLineShaped &
  Adds<
    | "refund_suggestion"
    | "refund_link_broken"
    | "refund_links_paused"
    | "refund_purchases"
    | "refund_part"
    | "category_from_purchase"
    | "refunded"
    | "spending_lines"
    | "share_of"
  >;

export type FlowCcExpenseMonthRow = {
  period_month: string;
  as_of_date: string;
  /** Sum of positive charges excluding `no_cuenta` and `deposits`, in the view's unit. */
  gastos_mes: number;
  /** All positive charges in the month (includes excluded categories). */
  gastos_real_mes: number;
  /** Sum of negative line amounts (abonos, MONTO CANCELADO, etc.). */
  abonos_mes: number;
  gastos_acumulado: number;
  gastos_real_acumulado: number;
  line_count: number;
};

export type FlowCcExpenseChartPoint = {
  as_of_date: string;
  gastos: number;
};



/** Stacked bar chart: one numeric field per category slug (positive gastos only). */

export type FlowCcExpenseCategoryChartPoint = {

  as_of_date: string;

  [categorySlug: string]: string | number;

};
