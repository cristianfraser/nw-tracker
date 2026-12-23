import { useEffect, useState } from "react";
import { queryKeys } from "../../queries/keys";
import { useQuery } from "@tanstack/react-query";
import { Button, Input } from "@crfrsr/ui";
import { api } from "../../api";
import { assignableCcExpenseCategories, ccExpenseCategoryPathLabel } from "../../ccExpenseCategories";
import { isCcExpenseTotalsExcludedSlug } from "../../ccExpenseLineBuckets";
import { amountFitsCoin, currencyFormatInfo, formatMoney, formatNumberInput, parseNumberInput } from "../../format";
import { shownNameText, useTranslation } from "../../i18n";
import { useSaveExpenseLinePiecesMutation } from "../../queries/hooks";
import type { CcExpenseCategoryDto, FlowCcExpenseLineRow } from "../../types";
import { ModalDrawer } from "../ui/ModalDrawer";
import { queryLoadError } from "../../queries/pageShapeReady";

// Row keys come from a counter, never from the position, so removing a middle row keeps the others' inputs.
let nextPieceRowKey = 0;

type PieceRow = {
  /** Stable React key: the stored seq is absent on a new row. */
  key: number;
  /** Kept so a saved piece keeps its big group and note. */
  seq?: number;
  /** '' = the line's own day. */
  spentOn: string;
  amountText: string;
  categorySlug: string;
};

/**
 * Breaks a card or checking purchase line (a cash withdrawal, one charge that paid for several
 * things) into dated pieces. What the pieces leave stays the line's own expense — the server
 * computes that remainder; this dialog only shows it while editing.
 */
export function ExpenseLinePiecesDialog({
  line,
  categories,
  onClose,
}: {
  /** The line (or one of its pieces / its remainder) whose pieces to edit; null = closed. */
  line: FlowCcExpenseLineRow | null;
  categories: readonly CcExpenseCategoryDto[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const source = line?.source === "cc" || line?.source === "checking" ? line.source : null;
  const lineId = line?.statement_line_id ?? 0;
  const open = source != null && lineId > 0;
  const query = useQuery({
    queryKey: queryKeys.expenseLinePieces(source, lineId),
    queryFn: () => api.expenseLinePieces(source!, lineId),
    enabled: open,
    staleTime: 0,
  });
  const loadError = queryLoadError(query);
  const save = useSaveExpenseLinePiecesMutation();
  const [rows, setRows] = useState<PieceRow[] | null>(null);
  // When this line was opened: the editor is seeded only from pieces fetched after it. The dialog
  // stays mounted between opens, so the cache can hold a copy from before the last save, and saving
  // that copy back would delete the pieces added since.
  const [openedAt, setOpenedAt] = useState(0);
  const openKey = open ? `${source}:${lineId}` : null;

  useEffect(() => {
    // Intended state machine: every open (also the same line again) clears the editor and the
    // save state, and stamps the open time; save.reset() is a mutation call, not derivable state.
    // react-doctor-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setRows(null);
    save.reset();
    setOpenedAt(openKey == null ? 0 : Date.now());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKey]);

  useEffect(() => {
    if (!open || !query.data || rows != null || openedAt === 0 || query.dataUpdatedAt < openedAt) return;
    setRows(
      query.data.pieces.map((p) => ({
        key: nextPieceRowKey++,
        seq: p.seq,
        spentOn: p.spent_on ?? "",
        amountText: formatNumberInput(p.amount),
        categorySlug: p.category_slug,
      }))
    );
  }, [open, query.data, query.dataUpdatedAt, openedAt, rows]);

  // Until the editor is seeded, cached data is a copy it must not use, so a failed fetch shows.
  const shownError = rows == null ? query.error : loadError;
  const pickable = assignableCcExpenseCategories(categories).filter((c) => !isCcExpenseTotalsExcludedSlug(c.slug));
  const data = query.data;
  const parsed = (rows ?? []).map((r) => parseNumberInput(r.amountText));
  const amounts = parsed.map((p) => (p.ok ? p.value : null));
  // Pieces are in the line's own currency (a dollar line's in dollars and cents).
  const minorDigits = data ? currencyFormatInfo(data.currency).minorDigits : 0;
  const scale = 10 ** minorDigits;
  const inCoins = (v: number) => Math.round(v * scale);
  const piecesTotal = amounts.reduce<number>((s, v) => s + inCoins(v ?? 0), 0) / scale;
  const remainder = data ? (inCoins(data.line_amount) - inCoins(piecesTotal)) / scale : 0;
  const money = (value: number) => formatMoney({ value, currency: data?.currency ?? "" });
  const amountError = parsed.some((p) => !p.ok)
    ? (parsed.find((p) => !p.ok) as { ok: false; message: string }).message
    : amounts.some((v) => v == null || v <= 0 || !amountFitsCoin(v, minorDigits))
      ? t("expenses.creditCard.pieces.amountRequired")
      : null;
  const formError = amountError ?? (remainder < 0 ? t("expenses.creditCard.pieces.over") : null);
  const saveError = save.error instanceof Error ? save.error.message : null;

  const update = (i: number, patch: Partial<PieceRow>) =>
    setRows((prev) => (prev ?? []).map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const onSave = async () => {
    if (!data || !rows || formError) return;
    await save.mutateAsync({
      source: data.source,
      line_id: data.line_id,
      pieces: rows.map((r, i) => ({
        ...(r.seq != null ? { seq: r.seq } : {}),
        spent_on: r.spentOn || null,
        amount: amounts[i]!,
        category_slug: r.categorySlug,
      })),
    });
    onClose();
  };

  return (
    <ModalDrawer
      open={open}
      onClose={onClose}
      title={t("expenses.creditCard.pieces.title", { merchant: line ? shownNameText(line.name) : "" })}
      closeAriaLabel={t("common.close")}
    >
      {shownError instanceof Error ? <p className="error">{shownError.message}</p> : null}
      {data && rows ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-6)", maxWidth: "40rem" }}>
          <p className="muted">{t("expenses.creditCard.pieces.intro", { date: data.line_date })}</p>
          <table>
            <thead>
              <tr>
                <th>{t("expenses.creditCard.pieces.colDate")}</th>
                <th>{t("expenses.creditCard.pieces.colAmount")}</th>
                <th>{t("expenses.creditCard.pieces.colCategory")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.key}>
                  <td>
                    <Input
                      type="date"
                      value={r.spentOn}
                      min={data.line_date}
                      placeholder={data.line_date}
                      onChange={(e) => update(i, { spentOn: e.target.value })}
                    />
                  </td>
                  <td>
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={r.amountText}
                      onChange={(e) => update(i, { amountText: e.target.value })}
                    />
                  </td>
                  <td>
                    <select aria-label={t("expenses.creditCard.pieces.colCategory")} value={r.categorySlug} onChange={(e) => update(i, { categorySlug: e.target.value })}>
                      {pickable.map((c) => (
                        <option key={c.slug} value={c.slug}>
                          {ccExpenseCategoryPathLabel(c)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <Button variant="ghost" onClick={() => setRows((prev) => (prev ?? []).filter((_, j) => j !== i))}>
                      {t("expenses.creditCard.pieces.remove")}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div>
            <Button
              variant="secondary"
              onClick={() => {
                const added: PieceRow = {
                  key: nextPieceRowKey++,
                  spentOn: "",
                  amountText: remainder > 0 ? formatNumberInput(remainder) : "",
                  categorySlug: pickable.some((c) => c.slug === data.category_slug)
                    ? data.category_slug
                    : (pickable[0]?.slug ?? ""),
                };
                setRows((prev) => [...(prev ?? []), added]);
              }}
            >
              {t("expenses.creditCard.pieces.add")}
            </Button>
          </div>
          <dl className="mono" style={{ display: "grid", gridTemplateColumns: "auto auto", gap: "var(--space-2) var(--space-7)", margin: 0 }}>
            <dt>{t("expenses.creditCard.pieces.line")}</dt>
            <dd style={{ margin: 0 }}>{money(data.line_amount)}</dd>
            <dt>{t("expenses.creditCard.pieces.inPieces")}</dt>
            <dd style={{ margin: 0 }}>{money(piecesTotal)}</dd>
            <dt>{t("expenses.creditCard.pieces.remainder")}</dt>
            <dd style={{ margin: 0 }}>{money(remainder)}</dd>
          </dl>
          {formError ? <p className="error">{formError}</p> : null}
          {saveError ? <p className="error">{saveError}</p> : null}
          <div data-form-actions="" style={{ display: "flex", gap: "var(--space-4)" }}>
            <Button data-default="" disabled={save.isPending || formError != null} onClick={() => void onSave()}>
              {save.isPending ? t("expenses.creditCard.pieces.saving") : t("expenses.creditCard.pieces.save")}
            </Button>
            <Button variant="secondary" onClick={onClose}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </ModalDrawer>
  );
}
