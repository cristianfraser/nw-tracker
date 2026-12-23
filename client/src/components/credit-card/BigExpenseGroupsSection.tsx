import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { PageGridTile } from "../layout/PageGridTile";
import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import { formatFlowMoney } from "../../flowsDisplay";
import type { DisplayUnit } from "../../queries/keys";
import type {
  BigGroupUsage,
  CcExpenseBigGroupDto,
  CcExpenseCategoryDto,
  FlowCcExpenseLineRow,
} from "../../types";
import {
  useDeleteCcExpenseBigGroupMutation,
  useHeldFlowsExpenseLines,
  useRenameCcExpenseBigGroupMutation,
} from "../../queries/hooks";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { CreditCardExpenseLinesTable } from "./CreditCardExpenseLinesTable";
import { Button } from "@crfrsr/ui";
import { loadableClass } from "../ui/Loadable";
import { cn } from "../../cn";
import styles from "./BigExpenseGroupsSection.module.css";
import { Tooltip } from "../ui/Tooltip";
import { confirmBox, promptBox } from "../ui/messageBox";

function BigGroupBlock({
  slug,
  label,
  total,
  unit,
  purchaseCount,
  includePreTax,
  categories,
  bigGroups,
  excludedFromChart,
  onToggleExcluded,
}: {
  slug: string;
  label: string;
  /** The group's spend in `unit`. */
  total: number;
  unit: DisplayUnit;
  purchaseCount: number;
  /** The page's «Include pre-tax expenses». */
  includePreTax: boolean;
  categories: readonly CcExpenseCategoryDto[];
  bigGroups: readonly CcExpenseBigGroupDto[];
  excludedFromChart: boolean;
  onToggleExcluded: () => void;
}) {
  const { t } = useTranslation();
  const rename = useRenameCcExpenseBigGroupMutation();
  const del = useDeleteCcExpenseBigGroupMutation();
  const [open, setOpen] = useState(false);
  const { displayUnit } = useDisplayPreferences();

  // The group's lines, fetched once the block is opened.
  const linesQuery = useHeldFlowsExpenseLines("expenses.bigGroupLines", 
    displayUnit,
    { kind: "big_group", slug, include_pre_tax: includePreTax },
    open
  );
  // Held across a unit switch (dimmed, in its own unit).
  const linesLoading = open && (linesQuery.data == null ? !linesQuery.error : linesQuery.loading);

  // A line moved out of the group (optimistic big-group patch) leaves the list at once.
  const groupLines = useMemo<readonly FlowCcExpenseLineRow[]>(
    () => (linesQuery.data?.lines ?? []).filter((ln) => ln.big_group_slug === slug),
    [linesQuery.data, slug]
  );

  const onRename = async () => {
    const message = t("expenses.creditCard.bigGroups.renamePrompt");
    const next = await promptBox({ title: t("messageBox.renameTitle"), message, initial: label });
    if (next == null) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === label) return;
    rename.mutate({ slug, label: trimmed });
  };

  const onDelete = async () => {
    const message = t("expenses.creditCard.bigGroups.deleteConfirm", { label, count: purchaseCount });
    if (!(await confirmBox({ title: t("messageBox.confirmDeleteTitle"), message }))) return;
    del.mutate(slug);
  };

  return (
    <section className={styles.block}>
      <div className={cn(styles.bar, open && styles.barOpen)}>
        <Button variant="ghost"
          className={styles.toggle}
          data-row-click=""
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span>
            <span data-disclosure="">{open ? "▾" : "▸"}</span> {label}
          </span>
          <span className={cn("mono muted", styles.totals)}>
            {formatFlowMoney(total, unit)} · {t("expenses.creditCard.bigGroups.purchaseCount", { count: purchaseCount })}
          </span>
        </Button>
        {DEMO_EDITS_LIMITED ? null : (
          <>
            <Button variant="ghost" disabled={rename.isPending} onClick={onRename}>
              {t("expenses.creditCard.bigGroups.renameAction")}
            </Button>
            <Tooltip content={purchaseCount > 0 ? t("expenses.creditCard.bigGroups.deleteBlockedHint") : null}>
              <Button variant="ghost" disabled={del.isPending || purchaseCount > 0} onClick={onDelete}>
                {t("expenses.creditCard.bigGroups.deleteAction")}
              </Button>
            </Tooltip>
          </>
        )}
        <label className={cn("radio-pill", styles.filter)}>
          <input type="checkbox" checked={excludedFromChart} onChange={onToggleExcluded} />
          <span data-focus-label="">{t("expenses.creditCard.bigGroups.chartFilterLabel")}</span>
        </label>
      </div>
      {open ? (
        linesQuery.error ? (
          <p className="error">{t("common.loadFailed")}</p>
        ) : (
          <CreditCardExpenseLinesTable
            lines={groupLines}
            categories={categories}
            bigGroups={bigGroups}
            showBigGroupControls
            emptyLabel={t("expenses.creditCard.bigGroups.emptyGroup")}
            loading={linesLoading}
            unit={linesQuery.data?.unit ?? null}
          />
        )
      ) : null}
    </section>
  );
}

export function BigExpenseGroupsSection({
  includePreTax,
  categories,
  bigGroups,
  usage,
  unit,
  isExcluded,
  toggleExcluded,
  loading,
}: {
  /** The page's «Include pre-tax expenses»: an opened group lists the payroll deductions too. */
  includePreTax: boolean;
  categories: readonly CcExpenseCategoryDto[];
  bigGroups: readonly CcExpenseBigGroupDto[];
  /** The groups that hold spend in the page's installment mode (server-built, gastos payload). */
  usage: readonly BigGroupUsage[];
  /** The gastos payload's unit, the one `usage` is stated in. */
  unit: DisplayUnit;
  isExcluded: (slug: string) => boolean;
  toggleExcluded: (slug: string) => void;
  loading?: boolean;
}) {
  const { t } = useTranslation();

  // Absent only once the lines have loaded and carry no big group; while loading, the title frame.
  if (usage.length === 0 && !loading) {
    return null;
  }

  return (
    <PageGridTile id="big-groups" className={loadableClass(loading)}>
      <h3>
        {t("expenses.creditCard.bigGroups.sectionTitle")}
      </h3>
      {usage.map((g) => (
        <BigGroupBlock
          key={g.slug}
          slug={g.slug}
          label={g.label}
          total={g.total}
          unit={unit}
          purchaseCount={g.purchase_count}
          includePreTax={includePreTax}
          categories={categories}
          bigGroups={bigGroups}
          excludedFromChart={isExcluded(g.slug)}
          onToggleExcluded={() => toggleExcluded(g.slug)}
        />
      ))}
    </PageGridTile>
  );
}
