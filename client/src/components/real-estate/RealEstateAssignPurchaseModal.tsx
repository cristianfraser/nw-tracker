import { useState } from "react";
import { ModalDrawer } from "../ui/ModalDrawer";
import { ColumnTable, type TableColumn } from "../ui/ColumnTable";
import { loadableClass } from "../ui/Loadable";
import { addCalendarMonths } from "../../calendarMonth";
import { formatMoney } from "../../format";
import { expenseKindLabel, useTranslation } from "../../i18n";
import { useRealEstateUnlinkedPurchases } from "../../queries/hooks";
import { useAssignRealEstatePurchaseMutation } from "../../queries/mutations";
import { Button, Input } from "@crfrsr/ui";
import { queryLoadError } from "../../queries/pageShapeReady";
import styles from "./RealEstateAssignPurchaseModal.module.css";

/** Kinds a purchase can be assigned to (mirrors REAL_ESTATE_LINKABLE_KINDS server-side). */
const ASSIGNABLE_KINDS = [
  "rent",
  "gastos_comunes",
  "electricidad",
  "gas",
  "internet",
  "water",
  "contribuciones",
  "management_fee",
] as const;

/** Gastos category slug for utility bills («Cuentas y servicios»). */
const BILLS_CATEGORY = "bills";

type Props = {
  place: { slug: string; label: string } | null;
  open: boolean;
  onClose: () => void;
};

/**
 * Purchase-first linking: pick unlinked gastos purchases and assign them to this place
 * as bills of the chosen kind — each bill row is created from the purchase itself.
 * Defaults scope the pool to the place's occupancy period and the «Cuentas y servicios»
 * category; multi-select assigns a whole run of months in one click.
 */
export function RealEstateAssignPurchaseModal({ place, open, onClose }: Props) {
  const { t } = useTranslation();
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<string>("rent");
  const [onlyBills, setOnlyBills] = useState(true);
  const [billPreviousMonth, setBillPreviousMonth] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const { data, isLoading, error: queryError } = useRealEstateUnlinkedPurchases(
    {
      q: q.trim(),
      place: place?.slug,
      kind,
      category: onlyBills ? BILLS_CATEGORY : undefined,
    },
    open && place != null
  );
  const error = queryLoadError({ data, error: queryError });
  const assignMutation = useAssignRealEstatePurchaseMutation();

  const err =
    error instanceof Error
      ? error.message
      : assignMutation.error instanceof Error
        ? assignMutation.error.message
        : null;

  const purchases = data?.purchases ?? [];

  const toggle = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const assignKeys = async (keys: string[]) => {
    if (!place || keys.length === 0) return;
    setBusy(true);
    try {
      const purchaseByKey = new Map(purchases.map((p) => [p.purchase_key, p]));
      for (const key of keys) {
        const purchase = purchaseByKey.get(key);
        // Sequential on purpose: each assignment is a write whose order (bill ids) follows the selection.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await assignMutation.mutateAsync({
          purchase_key: key,
          account_slug: place.slug,
          kind,
          bill_month:
            billPreviousMonth && purchase
              ? addCalendarMonths(purchase.purchase_month, -1)
              : undefined,
        });
      }
      setSelected(new Set());
    } finally {
      setBusy(false);
    }
  };

  type Purchase = (typeof purchases)[number];
  const select = (p: Purchase) => (
    <input
      type="checkbox"
      aria-label={p.merchant ?? "—"}
      checked={selected.has(p.purchase_key)}
      onChange={() => toggle(p.purchase_key)}
    />
  );
  const merchant = (p: Purchase) => (
    <>
      {p.merchant ?? "—"}
      {p.merchant_matches ? (
        <span className="muted" style={{ marginLeft: "var(--space-3)", fontSize: "var(--font-size-card-label)" }}>
          ({t("expenses.realEstate.merchantMatchHintKind")})
        </span>
      ) : null}
    </>
  );
  const assignButton = (p: Purchase) => (
    <Button disabled={busy} onClick={() => void assignKeys([p.purchase_key])}>
      {t("expenses.realEstate.assignConfirm")}
    </Button>
  );
  const columns: TableColumn<Purchase>[] = [
    { key: "select", header: null, cell: select, desktopOnly: true },
    {
      key: "merchant",
      header: t("expenses.realEstate.colLinkedMerchant"),
      cell: merchant,
      title: (p) => (
        <span className={styles.cardTitle}>
          {select(p)}
          <span>{merchant(p)}</span>
        </span>
      ),
    },
    {
      key: "date",
      header: t("expenses.realEstate.colLinkedDate"),
      className: "mono",
      cardClassName: "mono",
      cell: (p) => p.purchase_on ?? p.purchase_month,
    },
    {
      key: "origin",
      header: t("expenses.realEstate.colLinkedOrigin"),
      className: "muted",
      cellProps: () => ({ style: { fontSize: "var(--font-size-prose-sm)" } }),
      cell: (p) =>
        `${p.origin_label} · ${t(p.source === "checking" ? "expenses.creditCard.sourceChecking" : "expenses.creditCard.sourceCreditCard")}`,
    },
    {
      key: "amount",
      header: t("expenses.colAmount"),
      className: "mono",
      cardClassName: "mono",
      cell: (p) => formatMoney({ value: p.amount, currency: p.currency }),
    },
    { key: "assign", header: null, cell: assignButton, desktopOnly: true },
  ];

  return (
    <ModalDrawer
      open={open}
      onClose={onClose}
      title={t("expenses.realEstate.assignModalTitle")}
      subtitle={place?.label ?? null}
      closeAriaLabel={t("expenses.realEstate.linkModalClose")}
      className={styles.dialog}
    >
      <div
        style={{
          display: "flex",
          gap: "var(--space-6)",
          alignItems: "center",
          flexWrap: "wrap",
          marginBottom: "var(--space-6)",
        }}
      >
        <label style={{ display: "flex", gap: "var(--space-3)", alignItems: "center" }}>
          <span className="label-inline">{t("expenses.realEstate.assignKindLabel")}</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {ASSIGNABLE_KINDS.map((k) => (
              <option key={k} value={k}>
                {expenseKindLabel(k)}
              </option>
            ))}
          </select>
        </label>
        <label className="radio-pill" style={{ display: "flex", gap: "var(--space-3)", alignItems: "center" }}>
          <input
            type="checkbox"
            checked={onlyBills}
            onChange={(e) => setOnlyBills(e.target.checked)}
          />
          <span data-focus-label="">{t("expenses.realEstate.onlyBillsToggle")}</span>
        </label>
        <label className="radio-pill" style={{ display: "flex", gap: "var(--space-3)", alignItems: "center" }}>
          <input
            type="checkbox"
            checked={billPreviousMonth}
            onChange={(e) => setBillPreviousMonth(e.target.checked)}
          />
          <span data-focus-label="">{t("expenses.realEstate.billPreviousMonthToggle")}</span>
        </label>
        <div style={{ flex: 1, minWidth: "10rem" }}>
          <Input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("expenses.realEstate.assignSearchPlaceholder")}
          />
        </div>
        <Button variant="secondary"
          disabled={busy || selected.size === 0}
          onClick={() => void assignKeys([...selected])}
        >
          {busy
            ? t("common.loading")
            : t("expenses.realEstate.assignSelected", { count: selected.size })}
        </Button>
      </div>

      {!isLoading && err ? (
        <p className="error">{err}</p>
      ) : !isLoading && purchases.length === 0 ? (
        <p className="muted">{t("expenses.realEstate.noUnlinkedPurchases")}</p>
      ) : (
        <ColumnTable
          rows={purchases}
          columns={columns}
          rowKey={(p) => p.purchase_key}
          // The desktop columns' narrowest (≈520px in the default theme) plus a margin: below it,
          // as on a phone, the purchases are cards instead of running off the dialog.
          cardsBelow="36rem"
          tableStyle={{ fontSize: "var(--font-size-prose)" }}
          wrapClassName={loadableClass(isLoading)}
          loading={isLoading}
          cardTail={(p) => <div>{assignButton(p)}</div>}
        />
      )}
    </ModalDrawer>
  );
}
