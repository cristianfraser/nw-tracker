/**
 * Formatters for figures that are in one currency by their nature, not in the display unit
 * (docs/any-currency-plan.md C7). A view formats a display-unit value through the unit
 * (`formatMoney` / `formatCurrency`); it reaches for one of these only when the source fixes the
 * currency, and the name says which source. Each is the plain peso or dollar formatter.
 */
import { formatClp, formatMoney, formatUsd, formatUsdFine } from "./format";

/** An F22 code, a Chilean tax figure: stated in pesos by law. */
export const formatF22Pesos = (n: number): string => formatClp(n); // convention-ok: an F22 figure is stated in pesos by law

/** A foreign document's own dollars (a broker's dividend, a US salary) beside its F22 pesos. */
export const formatTaxDocumentDollars = (n: number): string => formatUsdFine(n); // convention-ok: the foreign document's dollars, as it states them

/** A Form 1040 line: stated in whole dollars by law. */
export const formatForm1040Dollars = (n: number): string => formatUsd(n); // convention-ok: a Form 1040 line is stated in dollars by law

/** A Form 1040 figure carried to the cent (a rate base, a basis per share). */
export const formatForm1040Cents = (n: number): string => formatUsdFine(n); // convention-ok: a Form 1040 figure is stated in dollars by law

/** The US estate-tax meter: the statute states its threshold, credit and tax in dollars. */
export const formatUsEstateDollars = (n: number): string => formatUsd(n); // convention-ok: US estate tax is stated in dollars by law

/** Chile's tax as the F22 states it, read by the 1040's foreign tax credit. */
export const formatChileTaxPesos = (n: number): string => formatClp(n); // convention-ok: Chile's tax as the F22 states it, in pesos

/**
 * A card's billing frame figure (statement facturado, cuotas, cupo, the facturación and month
 * modals): in the card's own billing currency, `billing_currency` of its payload.
 */
export const formatCardBilling = (n: number, billingCurrency: string): string => formatMoney({ value: n, currency: billingCurrency });

/** `formatCardBilling` bound to a card's billing currency, for cells and `formatOrDash`. */
export const cardBillingFormatter = (billingCurrency: string) => (n: number): string => formatCardBilling(n, billingCurrency);

/** The UF of a day in pesos (UF día). */
export const formatUfDayPesos = (n: number | null | undefined): string =>
  n == null ? "—" : formatMoney({ value: n, currency: "clp" }, { digits: 2 }); // convention-ok: the UF's value in pesos, to the cent

/** A checking cartola's printed pesos and the ledger anchor derived from it. */
export const formatCartolaPesos = (n: number): string => formatClp(n); // convention-ok: a checking cartola prints pesos

/** A peso checking debit paired with a card payment. */
export const formatCheckingPesos = (n: number): string => formatClp(n); // convention-ok: the checking account is a peso ledger

/** A liquidación's printed earnings lines (base salary, gratificación, colación, movilización). */
export const formatPayslipPesos = (n: number): string => formatClp(n); // convention-ok: a liquidación prints its lines in pesos

/** A grocery receipt's printed pesos. */
export const formatReceiptPesos = (n: number): string => formatClp(n); // convention-ok: a grocery receipt prints pesos

/** A USD/CLP rate: pesos per dollar. */
export const formatPesosPerDollar = (n: number): string => formatClp(n); // convention-ok: a USD/CLP rate is pesos per dollar

/** A simulated payslip's lines and totals: a Chilean liquidación is stated in pesos. */
export const formatIncomeRegimePesos = (n: number): string => formatClp(n); // convention-ok: a simulated liquidación is stated in pesos

/** An import preview's dollar leg, as the document states it. */
export const formatImportDollars = (n: number): string => formatUsdFine(n); // convention-ok: the imported document's dollars
