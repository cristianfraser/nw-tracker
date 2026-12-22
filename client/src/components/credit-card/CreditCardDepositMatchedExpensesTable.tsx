import { PageGridTile } from "../layout/PageGridTile";
import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import type { FlowCcExpenseLineRow } from "../../types";
import { useHeldFlowsExpenseLines } from "../../queries/hooks";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { Button } from "@crfrsr/ui";
import { loadableClass } from "../ui/Loadable";
import {
  CreditCardExpenseLinesTable,
  sortCreditCardExpenseLinesByAmountDesc,
} from "./CreditCardExpenseLinesTable";
import {
  CreditCardExpenseLinesSelectionPageFooter,
  CreditCardExpenseLinesSelectionProvider,
} from "./CreditCardExpenseLinesSelection";

const DEPOSIT_MATCHED_PAGE_SIZE = 10;

function isDepositLinkedExpenseLine(line: FlowCcExpenseLineRow): boolean {
  return (line.deposit_match?.length ?? 0) > 0 || (line.expense_deposit_links?.length ?? 0) > 0;
}

/** Lines paired with a deposit (`list=deposit_matched`), largest first. */
export function CreditCardDepositMatchedExpensesTable({ includePreTax }: { includePreTax: boolean }) {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  // Held across a unit switch (dimmed, in its own unit).
  const query = useHeldFlowsExpenseLines("expenses.depositMatched", displayUnit, { kind: "deposit_matched", include_pre_tax: includePreTax });
  const loading = query.data == null || query.loading;
  const categories = query.data?.categories ?? [];
  const lines = query.data?.lines;

  const unit = query.data?.unit ?? null;
  const depositMatched = useMemo(
    () =>
      unit == null || lines == null
        ? []
        : lines
            .filter(
              (ln) =>
                ln.line_role !== "installment_purchase_total" &&
                ln.amount.value > 0 &&
                isDepositLinkedExpenseLine(ln)
            )
            .sort(sortCreditCardExpenseLinesByAmountDesc(unit)),
    [lines, unit]
  );

  const paged = useMemo(() => {
    const chunks: FlowCcExpenseLineRow[][] = [];
    for (let i = 0; i < depositMatched.length; i += DEPOSIT_MATCHED_PAGE_SIZE) {
      chunks.push(depositMatched.slice(i, i + DEPOSIT_MATCHED_PAGE_SIZE));
    }
    return chunks;
  }, [depositMatched]);

  // The page index is clamped into range when the list shrinks (adjusted during render).
  const clampedPageIndex = paged.length === 0 ? 0 : Math.min(Math.max(currentPageIndex, 0), paged.length - 1);
  if (clampedPageIndex !== currentPageIndex) setCurrentPageIndex(clampedPageIndex);

  const currentLines = paged[currentPageIndex] ?? [];

  return (
    <PageGridTile id="deposit-matched">
      <h3>
        {t("expenses.creditCard.depositMatchedTableTitle")}
        <span className={loadableClass(loading, "muted mono")} style={{ fontSize: "var(--font-size-prose)", marginLeft: "var(--space-4)" }}>
          {depositMatched.length}
        </span>
      </h3>
      {query.error != null && query.data == null ? (
        <p className="error">{query.error instanceof Error ? query.error.message : t("common.loadFailed")}</p>
      ) : null}
      {paged.length > 1 ? (
        <div
          style={{ display: "flex", alignItems: "center", gap: "var(--space-5)", flexWrap: "wrap" }}
        >
          <Button variant="ghost"
            disabled={currentPageIndex === 0}
            onClick={() => setCurrentPageIndex((idx) => Math.max(0, idx - 1))}
          >
            {t("table.paginationPrev")}
          </Button>
          <label className="muted" style={{ fontSize: "var(--font-size-ui)" }}>
            {t("table.paginationPageAria")}
            <select
              value={currentPageIndex}
              onChange={(e) => setCurrentPageIndex(Number(e.target.value))}
              style={{ marginLeft: "var(--space-4)" }}
            >
              {paged.map((_rows, idx) => (
                // Pages are positional: the index is their identity.
                // react-doctor-disable-next-line react-doctor/no-array-index-as-key
                <option key={idx} value={idx}>
                  {`${t("table.paginationPageAria")} ${idx + 1}`}
                </option>
              ))}
            </select>
          </label>
          <Button variant="ghost"
            disabled={currentPageIndex === paged.length - 1}
            onClick={() => setCurrentPageIndex((idx) => Math.min(paged.length - 1, idx + 1))}
          >
            {t("table.paginationNext")}
          </Button>
        </div>
      ) : null}
      <CreditCardExpenseLinesSelectionProvider lines={currentLines}>
        <CreditCardExpenseLinesTable
          lines={currentLines}
          categories={categories}
          emptyLabel={t("expenses.creditCard.depositMatchedTableEmpty")}
          showCategoryControls
          enableCheckingNotes
          loading={loading}
          unit={query.data?.unit ?? null}
        />
        <CreditCardExpenseLinesSelectionPageFooter categories={categories} />
      </CreditCardExpenseLinesSelectionProvider>
    </PageGridTile>
  );
}
