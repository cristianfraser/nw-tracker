import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import { PageGridTile } from "../layout/PageGridTile";
import { Loadable } from "../ui/Loadable";
import { ColumnTable, type TableColumn } from "../ui/ColumnTable";
import { ChartEmptyState } from "../charts/ChartEmptyState";
import { GroceryInflationChart } from "../charts/GroceryInflationChart";
import { formatGroupedDecimalTrimmed, formatPct } from "../../format";
import { formatReceiptPesos } from "../../formatNative";
import { formatYearMonthLabel } from "../../formatDateLabel";
import type {
  GroceryInflationChange,
  GroceryInflationMover,
  GroceryInflationResponse,
} from "../../types/groceries";
import styles from "./GroceryInflationTile.module.css";

/** The canonical small unit an alias content is stored in, per base unit (server `CANONICAL_FACTOR`). */
const CONTENT_UNIT: Record<string, string> = { un: "un", g: "g", kg: "g", ml: "ml", l: "ml", m: "m" };

function signedPct(fraction: number): string {
  return `${fraction > 0 ? "+" : ""}${formatPct(fraction * 100, 1)}`;
}

/**
 * «Grocery inflation» on the groceries page: the basket index against the total and food IPC, the
 * products whose price per unit moved most, and the packages that shrank. Everything is the
 * server's (`GET /api/groceries/inflation`); the tile only picks and formats. Pesos are the
 * receipts' own, whatever the display unit.
 */
export function GroceryInflationTile({
  data,
  loading,
  onOpenProduct,
}: {
  data: GroceryInflationResponse | null;
  loading: boolean;
  onOpenProduct: (productId: number) => void;
}) {
  const { t } = useTranslation();
  const unitLabel = (unit: string) => t(`groceries.config.unit.${unit}`);
  const price = (m: GroceryInflationMover, value: number) =>
    m.basis === "normalized"
      ? t("groceries.inflation.movers.perUnit", { price: formatReceiptPesos(value), unit: unitLabel(m.base_unit) })
      : t("groceries.inflation.movers.perPackage", { price: formatReceiptPesos(value) });
  const priceAt = (m: GroceryInflationMover, value: number, month: string) =>
    t("groceries.inflation.movers.priceAt", { price: price(m, value), month: formatYearMonthLabel(month) });
  const changeClass = (x: number) => (x > 0 ? styles.up : x < 0 ? styles.down : undefined);

  const productButton = (m: GroceryInflationMover) => (
    <Button variant="link" className={styles.name} onClick={() => onOpenProduct(m.product_id)}>
      {m.name}
    </Button>
  );
  const columns: TableColumn<GroceryInflationMover>[] = [
    { key: "product", header: t("groceries.inflation.movers.colProduct"), cell: productButton },
    { key: "first", header: t("groceries.inflation.movers.colFirst"), cell: (m) => priceAt(m, m.first_price, m.first_month) },
    { key: "latest", header: t("groceries.inflation.movers.colLatest"), cell: (m) => priceAt(m, m.latest_price, m.latest_month) },
    {
      key: "change",
      header: t("groceries.inflation.movers.colChange"),
      headerClassName: "num",
      className: "num mono",
      cell: (m) => <span className={changeClass(m.change)}>{signedPct(m.change)}</span>,
    },
    {
      key: "lastChange",
      header: t("groceries.inflation.movers.colLastChange"),
      headerClassName: "num",
      className: "num mono",
      cell: (m) => (m.last_change == null ? "—" : <span className={changeClass(m.last_change)}>{signedPct(m.last_change)}</span>),
    },
  ];
  // The phone row: what moved and by how much, then both prices and the change since the previous month.
  const card = (m: GroceryInflationMover) => (
    <div className={styles.row}>
      {productButton(m)}
      <span className={styles.amount}>
        <span className={changeClass(m.change)}>{signedPct(m.change)}</span>
      </span>
      <span className={styles.sub}>
        {t("groceries.inflation.movers.cardLine", {
          first: priceAt(m, m.first_price, m.first_month),
          latest: priceAt(m, m.latest_price, m.latest_month),
        })}
        {m.last_change == null ? null : ` · ${t("groceries.inflation.movers.colLastChange")} ${signedPct(m.last_change)}`}
      </span>
    </div>
  );

  const changeLine = (labelKey: string, c: GroceryInflationChange | null) =>
    c == null ? null : (
      <li key={labelKey}>
        {c.twelve_months == null
          ? t("groceries.inflation.changeLine", { series: t(labelKey), cumulative: signedPct(c.cumulative) })
          : t("groceries.inflation.changeLine12", {
              series: t(labelKey),
              cumulative: signedPct(c.cumulative),
              twelve: signedPct(c.twelve_months),
            })}
      </li>
    );

  const firstMonth = data?.points[0]?.month;
  const byReason = (reason: string) =>
    (data?.excluded ?? []).filter((e) => e.reason === reason).map((e) => e.name).join(", ");
  const unknownSizes = byReason("unknown_sizes");
  const weighed = byReason("weighed_without_mass");

  return (
    <PageGridTile id="inflation">
      <h3>{t("groceries.inflation.title")}</h3>
      <Loadable loading={loading} className={styles.body}>
        {data == null || data.status === "ok" ? (
          <>
            <p className="muted">
              {firstMonth ? t("groceries.inflation.intro", { month: formatYearMonthLabel(firstMonth) }) : "\u00a0"}
            </p>
            <ul className={styles.changes}>
              {changeLine("groceries.inflation.series.paid", data?.change.paid ?? null)}
              {changeLine("groceries.inflation.series.list", data?.change.list ?? null)}
              {changeLine("groceries.inflation.series.ipcTotal", data?.change.ipc_total ?? null)}
              {changeLine("groceries.inflation.series.ipcFood", data?.change.ipc_food ?? null)}
            </ul>
            <div className={styles.chart}>
              {data && data.points.length > 0 ? (
                <GroceryInflationChart data={data} />
              ) : (
                <ChartEmptyState loading message="" />
              )}
            </div>
          </>
        ) : (
          <p className="muted">
            {data.status === "no_receipts" ? t("groceries.inflation.noReceipts") : t("groceries.inflation.noOverlap")}
          </p>
        )}
        {data?.ipc_food_status === "not_synced" ? <p className="muted">{t("groceries.inflation.foodNotSynced")}</p> : null}
        {data && data.unclassified.share > 0 ? (
          <p className="muted">
            {t("groceries.inflation.unclassified", { share: formatPct(data.unclassified.share * 100, 0) })}
          </p>
        ) : null}
        {unknownSizes ? <p className="muted">{t("groceries.inflation.excludedUnknownSizes", { names: unknownSizes })}</p> : null}
        {weighed ? <p className="muted">{t("groceries.inflation.excludedWeighed", { names: weighed })}</p> : null}

        <h4>{t("groceries.inflation.movers.title")}</h4>
        <ColumnTable
          rows={data?.movers ?? []}
          columns={columns}
          card={card}
          rowKey={(m) => m.product_id}
          cardsBelow="44rem"
          loading={data == null}
          emptyLabel={t("groceries.inflation.movers.none")}
          tableClassName="data-table"
        />

        {data && data.shrink_hints.length > 0 ? (
          <>
            <h4>{t("groceries.inflation.shrink.title")}</h4>
            <ul className={styles.hints}>
              {data.shrink_hints.map((h) => {
                const unit = CONTENT_UNIT[h.base_unit] ?? h.base_unit;
                return (
                  <li key={`${h.product_id}-${h.from_content}-${h.to_content}`}>
                    {t("groceries.inflation.shrink.line", {
                      name: h.name,
                      from: `${formatGroupedDecimalTrimmed(h.from_content)} ${unitLabel(unit)}`,
                      to: `${formatGroupedDecimalTrimmed(h.to_content)} ${unitLabel(unit)}`,
                      fromPrice: formatReceiptPesos(h.from_price),
                      toPrice: formatReceiptPesos(h.to_price),
                      change: signedPct(h.unit_change),
                    })}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </Loadable>
    </PageGridTile>
  );
}
