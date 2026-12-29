import { flowTypeNameWords, type FlowTypeName } from "nw-tracker-contracts/dto/flowTypeNames";
import {
  DEPOSIT_FLOW_KIND_PERSONAL,
  isDepositFlowKind,
  type DepositFlowKind,
} from "./depositFlowKind.js";
import {
  isBrokerageFlowKind,
  type BrokerageFlowKind,
} from "./brokerageFlowMovement.js";

export const FLOW_KIND_PAGO_CUOTA_HIPOTECARIO = "pago_cuota_hipotecario" as const;
/** Checking→CC payment mirror transfer (ccPaymentMirrors.ts) — internal to the CC-netted cash bucket. */
export const FLOW_KIND_PAGO_TARJETA = "pago_tarjeta" as const;
export const FLOW_KIND_PREPAGO_PARCIAL_HIPOTECARIO = "prepago_parcial_hipotecario" as const;
/**
 * Card → own cash account load (a MACH top-up paid with the card): the card leg is inert, as for
 * `pago_tarjeta` — card flows come from statement evidence — and the cash leg is its deposit.
 */
const FLOW_KIND_CARGA_TARJETA = "carga_tarjeta" as const;
/**
 * AFP fund switch: a transfer between two cuota accounts carrying both counts — the cuotas
 * sold on the from-leg (`units_delta`) and the cuotas bought on the to-leg
 * (`counter_units_delta`). Ordinary transfer legs to every flow reader (a withdrawal from the
 * sender, a deposit into the receiver; inside the AFP group they cancel).
 */
export const FLOW_KIND_AFP_FUND_SWITCH = "afp_fund_switch" as const;
/** A stock split's new shares on the holder (`equitySplits.ts`): units only, no money. */
export const FLOW_KIND_STOCK_SPLIT = "stock_split" as const;
/**
 * A change of pension manager inside one account (`pensionAccountStays.ts`): the units bought less the units
 * sold, and no money. Between two accounts it is an {@link FLOW_KIND_AFP_FUND_SWITCH}.
 */
export const FLOW_KIND_PENSION_MANAGER_CHANGE = "pension_manager_change" as const;
/**
 * The balancing entry of a history gap (`bankHistoryGaps.ts`): months with no bank statement, whose
 * net the statements around them state. Not a movement of money: readers of income, expenses and
 * transfers leave it out.
 */
export const FLOW_KIND_HISTORY_GAP = "history_gap" as const;

/**
 * Shares a position held before its first document on file (`positionOpeningHoldings.ts`): units,
 * and money only when a person stated what they cost. Never a trade against a cash account.
 */
export const FLOW_KIND_OPENING_UNITS = "opening_units" as const;

/**
 * Money an account held before its first document on file (a broker's cash, `cashOpeningBalances.ts`; a
 * pension fund's cuotas, `pensionAccountCertificatesApply.ts`): a balance on its account, positive, in
 * the account's currency. Never a deposit a document states,
 * an income or a transfer leg.
 */
export const FLOW_KIND_OPENING_BALANCE = "opening_balance" as const;

export type MortgageFlowKind =
  | typeof FLOW_KIND_PAGO_CUOTA_HIPOTECARIO
  | typeof FLOW_KIND_PREPAGO_PARCIAL_HIPOTECARIO;

export type MovementFlowType =
  | DepositFlowKind
  | MortgageFlowKind
  | BrokerageFlowKind
  | typeof FLOW_KIND_PAGO_TARJETA
  | typeof FLOW_KIND_CARGA_TARJETA
  | typeof FLOW_KIND_AFP_FUND_SWITCH
  | typeof FLOW_KIND_STOCK_SPLIT
  | typeof FLOW_KIND_PENSION_MANAGER_CHANGE
  | typeof FLOW_KIND_HISTORY_GAP
  | typeof FLOW_KIND_OPENING_UNITS
  | typeof FLOW_KIND_OPENING_BALANCE
  | "withdrawal"
  | "deposit"
  | "other";

/**
 * The type of a transfer shown once, between two accounts of the same page (group flows). A
 * kind-less transfer has no side to call it a deposit or a withdrawal from: in one currency it
 * is «Traspaso <CODE>» (`internal_transfer_<code>`, any currency), between two currencies a
 * «Cambio de divisas» whatever the pair (the amount column shows it). A kind that reads the same
 * from either side (a share purchase, a dividend, a card payment, …) keeps its type.
 * `originLegType` is the type the origin's leg carries.
 */
export function internalTransferFlowType(
  originLegType: MovementFlowType,
  currency: string,
  counterCurrency: string | null
): { flow_type: string; flow_type_name: FlowTypeName } {
  if (originLegType !== "withdrawal") {
    return {
      flow_type: originLegType,
      flow_type_name: movementFlowTypeName(originLegType, { currency, counter_currency: counterCurrency }),
    };
  }
  if (counterCurrency != null && counterCurrency !== currency) {
    return {
      flow_type: "internal_fx_exchange",
      flow_type_name: { key: "internal_fx_exchange", currency: null, counter_currency: null },
    };
  }
  return {
    flow_type: `internal_transfer_${currency}`,
    flow_type_name: { key: "internal_transfer", currency: currencyCode(currency), counter_currency: null },
  };
}

function isMortgageFlowKind(flowKind: string | null | undefined): flowKind is MortgageFlowKind {
  return (
    flowKind === FLOW_KIND_PAGO_CUOTA_HIPOTECARIO ||
    flowKind === FLOW_KIND_PREPAGO_PARCIAL_HIPOTECARIO
  );
}

export function movementFlowTypeFromRow(row: {
  /** Signed CLP delta from the viewing account's perspective (kind-less single-leg rows are all CLP). */
  signed_clp_delta: number;
  flow_kind?: string | null;
  transfer_direction?: "out" | "in" | null;
  /** The movement's own currency: a kind-less transfer is named in it (a dollar transfer is not «CLP»). */
  currency: string;
}): MovementFlowType {
  if (row.transfer_direction === "out" || row.transfer_direction === "in") {
    if (isBrokerageFlowKind(row.flow_kind)) return row.flow_kind;
    if (row.flow_kind === FLOW_KIND_PAGO_TARJETA) return FLOW_KIND_PAGO_TARJETA;
    if (row.flow_kind === FLOW_KIND_CARGA_TARJETA) return FLOW_KIND_CARGA_TARJETA;
    if (row.flow_kind === FLOW_KIND_AFP_FUND_SWITCH) return FLOW_KIND_AFP_FUND_SWITCH;
    // A kind-less transfer's leg: a withdrawal from the sender, a deposit into the receiver, in
    // the movement's own currency (the label names it).
    return row.transfer_direction === "out" ? "withdrawal" : "deposit";
  }
  if (isBrokerageFlowKind(row.flow_kind)) return row.flow_kind;
  if (row.flow_kind === FLOW_KIND_STOCK_SPLIT) return FLOW_KIND_STOCK_SPLIT;
  if (row.flow_kind === FLOW_KIND_PENSION_MANAGER_CHANGE) return FLOW_KIND_PENSION_MANAGER_CHANGE;
  if (row.flow_kind === FLOW_KIND_HISTORY_GAP) return FLOW_KIND_HISTORY_GAP;
  if (row.flow_kind === FLOW_KIND_OPENING_UNITS) return FLOW_KIND_OPENING_UNITS;
  if (row.flow_kind === FLOW_KIND_OPENING_BALANCE) return FLOW_KIND_OPENING_BALANCE;
  // Flow kind is resolved at write time and stored in the column (never parsed from the note).
  if (isMortgageFlowKind(row.flow_kind)) return row.flow_kind;
  if (isDepositFlowKind(row.flow_kind)) return row.flow_kind;
  return movementFlowTypeFromSignedClp(row.signed_clp_delta);
}

/** Fallback for movements whose `flow_kind` column is unset: the sign decides. */
export function movementFlowTypeFromSignedClp(signedClpDelta: number): MovementFlowType {
  if (signedClpDelta < 0) return "withdrawal";
  if (signedClpDelta === 0 || !Number.isFinite(signedClpDelta)) return "other";
  return DEPOSIT_FLOW_KIND_PERSONAL;
}

/** The currencies a movement moves: its own, and a conversion's other side. */
export type MovementCurrencies = { currency: string; counter_currency: string | null };

const currencyCode = (c: string): string => c.toUpperCase();

/**
 * A flow type's name (`FlowTypeName`, worded by the client). A name that names a currency takes it
 * from the movement, never from the kind's name: «Depósito CLP», «Retiro USD», «Compra USD / Venta
 * CLP» are the codes the row carries, so another currency needs no new key.
 */
export function movementFlowTypeName(flowType: MovementFlowType, currencies: MovementCurrencies): FlowTypeName {
  const own = currencyCode(currencies.currency);
  switch (flowType) {
    case "deposit":
    case "withdrawal":
      return { key: flowType, currency: own, counter_currency: null };
    case "fx_purchase":
      return {
        key: "fx_purchase",
        currency: currencyCode(currencies.counter_currency ?? currencies.currency),
        counter_currency: null,
      };
    case "fx_exchange":
      if (currencies.counter_currency == null) {
        throw new Error(`A currency purchase without its other currency (${currencies.currency})`);
      }
      return { key: "fx_exchange", currency: currencyCode(currencies.counter_currency), counter_currency: own };
    case "other":
    case "stock_buy":
    case "stock_sell":
    case "dividend_payout":
    case "stock_split":
    case "pension_manager_change":
    case "opening_units":
    case "option_sell_open":
    case "option_sell_close":
    case "option_buy_open":
    case "option_buy_close":
    case "option_expire":
    case "option_assign":
    case "savings_earnings":
    case "cash_fee":
    case "state_bonus":
    case "state_bonus_transfer_in":
    case "pago_cuota_hipotecario":
    case "prepago_parcial_hipotecario":
    case "pago_tarjeta":
    case "carga_tarjeta":
    case "afp_fund_switch":
    case "history_gap":
    case "opening_balance":
      return { key: flowType, currency: null, counter_currency: null };
  }
}

/** The words the flows search matches a type by: both languages, so `q` finds it in either. */
export function flowTypeSearchText(name: FlowTypeName): string {
  return `${flowTypeNameWords(name, "es")}\n${flowTypeNameWords(name, "en")}`;
}
