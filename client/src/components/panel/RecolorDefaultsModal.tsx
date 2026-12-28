import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { RecolorDefaults } from "nw-tracker-contracts/requests/accounts";
import { api } from "../../api";
import { entityCss } from "../../chartTheme";
import { cn } from "../../cn";
import { dataFill } from "../../dataColors";
import { useRecolorPreview } from "../../queries/hooks";
import { invalidateResources, resources } from "../../queries/resources";
import { resolveNavTreeLabel } from "../../sidebarNavFromApi";
import type { RecolorPreviewItem } from "../../types";
import { LoadError } from "../ui/LoadError";
import { Loadable } from "../ui/Loadable";
import { ModalDrawer } from "../ui/ModalDrawer";
import { useDialogButtonOrder } from "../ui/MessageActions";
import styles from "./RecolorDefaultsModal.module.css";

const NONE: RecolorDefaults = { account_ids: [], group_slugs: [] };

const isTicked = (item: RecolorPreviewItem, ticked: RecolorDefaults): boolean =>
  item.on_default || (item.kind === "account" ? ticked.account_ids.includes(item.account_id) : ticked.group_slugs.includes(item.slug));

/** The ticks with `items` on or off; a row still on a default needs none. */
function withTicks(ticked: RecolorDefaults, items: readonly RecolorPreviewItem[], on: boolean): RecolorDefaults {
  const accounts = new Set(ticked.account_ids);
  const groups = new Set(ticked.group_slugs);
  for (const item of items) {
    if (item.on_default || item.color_rgb === null) continue;
    if (item.kind === "account") accounts[on ? "add" : "delete"](item.account_id);
    else groups[on ? "add" : "delete"](item.slug);
  }
  return { account_ids: [...accounts].sort((a, b) => a - b), group_slugs: [...groups].sort() };
}

function Swatch({ rgb }: { rgb: string | null }) {
  return <i className={styles.swatch} style={rgb ? { background: dataFill(entityCss(rgb)) } : undefined} aria-hidden />;
}

/**
 * New default colours for the accounts and groups, seen before they are stored. The ones still on a default are always
 * in; an older or a picked colour changes only when its row is ticked.
 */
export function RecolorDefaultsModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [ticked, setTicked] = useState(NONE);
  const { data, error, isPlaceholderData } = useRecolorPreview(ticked);
  const items = data?.items ?? [];
  const older = items.filter((i) => !i.on_default && i.color_rgb !== null);
  const allTicked = older.length > 0 && older.every((i) => isTicked(i, ticked));
  const changes = items.filter((i) => i.next_color_rgb !== null && i.next_color_rgb !== i.color_rgb).length;

  const apply = useMutation({
    mutationFn: () => api.recolorDefaults(ticked),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.accountLists(), resources.entityColors());
      onClose();
    },
  });

  const okFirst = useDialogButtonOrder() === "ok-first";
  const cancel = (
    <Button variant="secondary" onClick={onClose} disabled={apply.isPending}>
      {t("common.cancel")}
    </Button>
  );
  const save = (
    <Button data-default="" onClick={() => apply.mutate()} disabled={apply.isPending || isPlaceholderData || (changes === 0 && older.every((i) => !isTicked(i, ticked)))}>
      {apply.isPending ? t("common.saving") : t("panelAccounts.recolor.apply", { count: changes })}
    </Button>
  );

  return (
    <ModalDrawer
      open
      onClose={onClose}
      title={t("panelAccounts.recolor.title")}
      footer={okFirst ? <div data-form-actions="">{save}{cancel}</div> : <>{cancel}{" "}{save}</>}
    >
      <p className={cn("muted", styles.note)}>{t("panelAccounts.recolor.note")}</p>
      {apply.error ? <p className="error">{apply.error.message}</p> : null}
      {error && !data ? <LoadError error={error} /> : null}
      <Loadable loading={!data && !error}>
        {older.length > 0 ? (
          <label className={styles.all}>
            <input type="checkbox" checked={allTicked} onChange={(e) => setTicked(withTicks(ticked, older, e.target.checked))} />
            {t("panelAccounts.recolor.all")}
          </label>
        ) : null}
        <ul className={styles.list}>
          {items.map((item) => {
            const name = item.kind === "group" ? resolveNavTreeLabel(item) : item.label;
            return (
              <li key={item.kind === "group" ? item.slug : item.account_id} style={{ "--depth": item.depth } as CSSProperties}>
                <label className={cn(styles.row, item.kind === "group" && styles.group)}>
                  <input
                    type="checkbox"
                    checked={isTicked(item, ticked)}
                    disabled={item.on_default || item.color_rgb === null}
                    onChange={(e) => setTicked(withTicks(ticked, [item], e.target.checked))}
                  />
                  <span className={styles.name}>{name}</span>
                  <Swatch rgb={item.color_rgb} />
                  <span aria-hidden>→</span>
                  <Swatch rgb={item.next_color_rgb ?? item.color_rgb} />
                </label>
              </li>
            );
          })}
        </ul>
      </Loadable>
    </ModalDrawer>
  );
}
