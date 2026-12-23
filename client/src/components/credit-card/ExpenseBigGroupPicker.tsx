import { useCallback, useState } from "react";
import { Button } from "@crfrsr/ui";
import { useTranslation } from "../../i18n";
import {
  useCreateCcExpenseBigGroupMutation,
  usePutCcExpensePurchaseBigGroupMutation,
} from "../../queries/hooks";
import type { CcExpenseBigGroupDto } from "../../types";
import { PillPicker } from "../ui/PillPicker";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { oneOf, themeStore, type TraitReader } from "../../themeTraits";

/** How a choice from a short list is drawn (`--choice-control`): the pill picker, or a drop-down list. */
const choiceControl = themeStore((get: TraitReader) => oneOf("--choice-control", get("--choice-control"), ["pill", "select"]));
/** The drop-down's entry that names a new group: no group's slug can hold a space. */
const NEW_GROUP = "new group";
import { promptBox } from "../ui/messageBox";

/** Big groups carry no colour of their own: one neutral pill for all. */
const BIG_GROUP_PILL_COLOR = "#475569";

/** An expense's big group (trip, remodeling…) as a pill picker, like its category. */
export function ExpenseBigGroupPicker({
  purchaseKey,
  value,
  groups,
}: {
  purchaseKey: string;
  value: string | null;
  groups: readonly CcExpenseBigGroupDto[];
}) {
  const { t } = useTranslation();
  const put = usePutCcExpensePurchaseBigGroupMutation();
  const create = useCreateCcExpenseBigGroupMutation();
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const asSelect = choiceControl.use() === "select";

  const pending =
    (put.isPending && put.variables?.purchase_key === purchaseKey) || create.isPending || creating;

  const persist = useCallback(
    (groupSlug: string | null) => put.mutate({ purchase_key: purchaseKey, group_slug: groupSlug }),
    [purchaseKey, put]
  );

  const onCreate = async () => {
    setCreating(true);
    setCreateError(null);
    try {
      const label = await promptBox({ title: t("messageBox.newGroupTitle"), message: t("expenses.creditCard.bigGroups.createPrompt") });
      const trimmed = label?.trim();
      if (!trimmed) return;
      const group = await create.mutateAsync(trimmed);
      persist(group.slug);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  const current = groups.find((g) => g.slug === value);
  const shown = current ? { key: current.slug, label: current.label, color: BIG_GROUP_PILL_COLOR } : null;
  if (asSelect) {
    return (
      <>
        <select
          value={value ?? ""}
          disabled={pending}
          aria-label={t("expenses.creditCard.lineRow.bigGroupPickerAria", {
            group: shown?.label ?? t("expenses.creditCard.lineRow.noBigGroup"),
          })}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            if (e.target.value === NEW_GROUP) void onCreate();
            else persist(e.target.value === "" ? null : e.target.value);
          }}
        >
          <option value="">{t("expenses.creditCard.lineRow.noBigGroup")}</option>
          {groups.map((g) => (
            <option key={g.slug} value={g.slug}>
              {g.label}
            </option>
          ))}
          {DEMO_EDITS_LIMITED ? null : <option value={NEW_GROUP}>{t("expenses.creditCard.bigGroups.createOption")}</option>}
        </select>
        {createError ? (
          <span className="error" role="alert">
            {createError}
          </span>
        ) : null}
      </>
    );
  }
  return (
    <PillPicker
      value={shown}
      emptyLabel={t("expenses.creditCard.lineRow.noBigGroup")}
      options={groups.map((g) => ({ key: g.slug, label: g.label, color: BIG_GROUP_PILL_COLOR }))}
      onSelect={(slug) => persist(slug)}
      onClear={() => persist(null)}
      clearLabel={t("expenses.creditCard.lineRow.clearBigGroupAria")}
      ariaLabel={t("expenses.creditCard.lineRow.bigGroupPickerAria", {
        group: shown?.label ?? t("expenses.creditCard.lineRow.noBigGroup"),
      })}
      pending={pending}
      footer={
        // The demo opens assigning a big group, not naming a new one (free text).
        DEMO_EDITS_LIMITED ? undefined : (
          <>
            <Button variant="ghost" size="sm" onClick={() => void onCreate()}>
              {t("expenses.creditCard.bigGroups.createOption")}
            </Button>
            {createError ? (
              <span className="error" role="alert">
                {createError}
              </span>
            ) : null}
          </>
        )
      }
    />
  );
}
