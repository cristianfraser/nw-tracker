/**
 * A movement's type as a list row shows it (flows table, «Últimos movimientos»), named by a key
 * and the currency codes its wording takes; the client words it in the UI language
 * (`flowTypeNameText`, client `i18n/index.ts`, copy `flows.types.*` in `master.json`).
 *
 * The server keeps the same words here for what it reads itself: the flows search (`q` matches
 * the type in either language) and the XLSX export's Spanish «tipo». A client test holds this
 * table to `master.json`, so the two copies cannot drift.
 */

/** Keys whose wording names a currency (`currency`, and `counter_currency` for `fx_exchange`). */
export const CURRENCY_NAMED_FLOW_TYPE_KEYS = [
  "deposit",
  "withdrawal",
  "fx_purchase",
  "fx_exchange",
  "internal_transfer",
] as const;

export const FLOW_TYPE_NAME_KEYS = [
  ...CURRENCY_NAMED_FLOW_TYPE_KEYS,
  "internal_fx_exchange",
  "stock_buy",
  "stock_sell",
  "dividend_payout",
  "savings_earnings",
  "cash_fee",
  "cash_fee_provisional",
  "other",
  "option_sell_open",
  "option_buy_open",
  "option_buy_close",
  "option_sell_close",
  "option_expire",
  "option_assign",
  "state_bonus",
  "state_bonus_transfer_in",
  "pago_cuota_hipotecario",
  "prepago_parcial_hipotecario",
  "pago_tarjeta",
  "carga_tarjeta",
  "afp_fund_switch",
  "stock_split",
  "pension_manager_change",
  "history_gap",
  "opening_balance",
  "opening_units",
] as const;

export type FlowTypeNameKey = (typeof FLOW_TYPE_NAME_KEYS)[number];
export type CurrencyNamedFlowTypeKey = (typeof CURRENCY_NAMED_FLOW_TYPE_KEYS)[number];

/**
 * A row's type. `currency` / `counter_currency` are the upper-case codes the wording names (a
 * currency purchase's `currency` is the currency bought); both null on a key that names none, and
 * on a type filter option whose rows name several (`Deposit` for deposits in pesos and dollars).
 */
export type FlowTypeName = {
  key: FlowTypeNameKey;
  currency: string | null;
  counter_currency: string | null;
};

export function isCurrencyNamedFlowTypeKey(key: FlowTypeNameKey): key is CurrencyNamedFlowTypeKey {
  return (CURRENCY_NAMED_FLOW_TYPE_KEYS as readonly string[]).includes(key);
}

type Words = { es: string; en: string };

/**
 * The words of each key: `plain` with no currency, `named` with `{{currency}}` (and
 * `{{counter_currency}}`) — i18next's interpolation, which `master.json` uses verbatim.
 */
export const FLOW_TYPE_NAME_WORDS: {
  plain: Record<FlowTypeNameKey, Words>;
  named: Record<CurrencyNamedFlowTypeKey, Words>;
} = {
  plain: {
    deposit: { es: "Depósito", en: "Deposit" },
    withdrawal: { es: "Retiro", en: "Withdrawal" },
    fx_purchase: { es: "Compra de divisas", en: "Currency purchase" },
    fx_exchange: { es: "Compra / venta de divisas", en: "Currency exchange" },
    internal_transfer: { es: "Traspaso", en: "Transfer" },
    internal_fx_exchange: { es: "Cambio de divisas", en: "Currency exchange" },
    stock_buy: { es: "Compra acciones", en: "Stock buy" },
    stock_sell: { es: "Venta acciones", en: "Stock sale" },
    dividend_payout: { es: "Dividendo", en: "Dividend" },
    savings_earnings: { es: "Interés / rentabilidad", en: "Interest / returns" },
    cash_fee: { es: "Comisión", en: "Fee" },
    cash_fee_provisional: { es: "Comisión provisional", en: "Provisional fee" },
    other: { es: "Otro", en: "Other" },
    option_sell_open: { es: "Venta de opción (apertura)", en: "Option sold to open" },
    option_buy_open: { es: "Compra de opción (apertura)", en: "Option bought to open" },
    option_buy_close: { es: "Compra de opción (cierre)", en: "Option bought to close" },
    option_sell_close: { es: "Venta de opción (cierre)", en: "Option sold to close" },
    option_expire: { es: "Vencimiento de opción", en: "Option expired" },
    option_assign: { es: "Asignación de opción", en: "Option assigned" },
    state_bonus: { es: "Aporte estatal", en: "State bonus" },
    state_bonus_transfer_in: {
      es: "Traspaso bonificación (otra Institución)",
      en: "State bonus transferred in",
    },
    pago_cuota_hipotecario: { es: "Pago cuota hipotecario", en: "Mortgage payment" },
    prepago_parcial_hipotecario: { es: "Prepago parcial hipotecario", en: "Mortgage prepayment" },
    pago_tarjeta: { es: "Pago tarjeta", en: "Card payment" },
    carga_tarjeta: { es: "Carga desde tarjeta", en: "Top-up from card" },
    afp_fund_switch: { es: "Traspaso AFP", en: "Pension fund switch" },
    stock_split: { es: "División de acciones", en: "Stock split" },
    pension_manager_change: { es: "Cambio de AFP", en: "Change of pension manager" },
    history_gap: { es: "Historia faltante", en: "Missing history" },
    opening_balance: { es: "Saldo anterior a los documentos", en: "Balance held before the documents" },
    opening_units: { es: "Tenencia anterior a los documentos", en: "Shares held before the documents" },
  },
  named: {
    deposit: { es: "Depósito {{currency}}", en: "Deposit {{currency}}" },
    withdrawal: { es: "Retiro {{currency}}", en: "Withdrawal {{currency}}" },
    fx_purchase: { es: "Compra {{currency}}", en: "Buy {{currency}}" },
    fx_exchange: {
      es: "Compra {{currency}} / Venta {{counter_currency}}",
      en: "Buy {{currency}} / Sell {{counter_currency}}",
    },
    internal_transfer: { es: "Traspaso {{currency}}", en: "Transfer {{currency}}" },
  },
};

/** The type's words in one language, for the server's own readers (search, export). */
export function flowTypeNameWords(name: FlowTypeName, lang: "es" | "en"): string {
  const { key, currency, counter_currency } = name;
  if (currency == null || !isCurrencyNamedFlowTypeKey(key)) return FLOW_TYPE_NAME_WORDS.plain[key][lang];
  return FLOW_TYPE_NAME_WORDS.named[key][lang]
    .replace("{{currency}}", currency)
    .replace("{{counter_currency}}", counter_currency ?? "");
}
