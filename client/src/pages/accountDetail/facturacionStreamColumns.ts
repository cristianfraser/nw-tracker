import { cn } from "../../cn";
import { formatMoney } from "../../format";
import { formatCardBilling } from "../../formatNative";
import type { CcFacturacionDto, CcFacturacionStreamDto } from "../../types";
import type { TableColumn } from "../../components/ui/ColumnTable";
import styles from "../AccountDetailPage.module.css";

/**
 * One stream of a facturación (`streams[]`, the frame's included), the same render for every stream:
 * what it billed in its own currency, its billing-currency figure in parentheses when it is another
 * currency's, and the cuotas it bills when another stream's plans bill some (the frame stream's are
 * the «cuota a pagar» column). Null when the stream billed nothing on record.
 */
function formatStreamFacturado(
  stream: CcFacturacionStreamDto,
  billingCurrency: string,
  t: Translate
): string | null {
  if (stream.facturado == null || !Number.isFinite(stream.facturado)) return null;
  const own = formatMoney({ value: stream.facturado, currency: stream.currency });
  const other = stream.currency !== billingCurrency;
  const inBilling =
    other && stream.billing_amount != null && Number.isFinite(stream.billing_amount)
      ? ` (${formatCardBilling(stream.billing_amount, billingCurrency)})`
      : "";
  const cuotas =
    other && stream.cuota_a_pagar != null
      ? ` · ${t("accountDetail.creditCard.streamCuotas", { amount: formatMoney({ value: stream.cuota_a_pagar, currency: stream.currency }) })}`
      : "";
  return `${own}${inBilling}${cuotas}`;
}

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/**
 * The facturación's stream columns: the frame stream's (`billing_currency`) and every other stream's,
 * each drawn by the same per-stream render ({@link formatStreamFacturado}) in the desktop cell and the
 * mobile card alike (one column list, `ColumnTable`).
 */
export function facturacionStreamColumns(billingCurrency: string, t: Translate): TableColumn<CcFacturacionDto>[] {
  return [
    {
      key: "facturado",
      header: t("account.creditCard.colFacturadoIn", { currency: billingCurrency.toUpperCase() }),
      className: "mono",
      section: 1,
      cell: (row) => frameStreamCell(row, billingCurrency, t),
    },
    {
      key: "facturadoForeign",
      header: t("accountDetail.creditCard.colFacturadoForeign"),
      className: cn("mono", styles.nowrap),
      section: 1,
      cell: (row) => otherStreamsCell(row, billingCurrency, t),
    },
  ];
}

/** The frame stream's cell (desktop column and mobile row alike); «—» when it billed nothing. */
function frameStreamCell(row: CcFacturacionDto, billingCurrency: string, t: Translate): string {
  const frame = row.streams.find((st) => st.currency === billingCurrency);
  return (frame && formatStreamFacturado(frame, billingCurrency, t)) ?? "—";
}

/** Every other stream of the facturación in one cell, each by the same render; «—» when none billed. */
function otherStreamsCell(row: CcFacturacionDto, billingCurrency: string, t: Translate): string {
  const parts = row.streams
    .filter((st) => st.currency !== billingCurrency)
    .map((st) => formatStreamFacturado(st, billingCurrency, t))
    .filter((p): p is string => p != null);
  return parts.length > 0 ? parts.join(" · ") : "—";
}
