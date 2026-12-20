import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@crfrsr/ui";
import { queryKeys } from "../../queries/keys";
import { api } from "../../api";
import { useTranslation } from "../../i18n";
import { ModalDrawer } from "../ui/ModalDrawer";
import { ExportToolbarButton } from "../export/ExportModal";
import { AccountImportPanel, useAccountImportSlots } from "./AccountImportPanel";

/**
 * An account page's actions, one right-aligned row at the page's end: — each only once the server
 * states the capability — «Add movement» (the bundle's `movement_create` form) and «Import» (the
 * import specs), each opening its form in a modal, then the always-drawn export. The capabilities
 * are known only once their payloads are in, so they are buttons left of the export, never tiles:
 * their arrival moves nothing on the page.
 */
export function AccountActions({
  accountId,
  movementForm,
  withExport = true,
}: {
  accountId: number;
  /** The capability form (`useAccountMovementForm`), null while unknown or absent. */
  movementForm: ReactNode | null;
  /** The depto page exports from its header. */
  withExport?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<"movement" | "import" | null>(null);
  const { data: specs } = useQuery({
    queryKey: queryKeys.accountImportSpecs(accountId),
    queryFn: () => api.accountImportSpecs(accountId),
  });
  const importSlots = useAccountImportSlots(accountId, specs ?? null, t);
  const close = () => setOpen(null);
  return (
    <>
      {movementForm != null ? (
        <Button variant="secondary" onClick={() => setOpen("movement")}>
          {t("accountDetail.actions.addMovement")}
        </Button>
      ) : null}
      {importSlots.length > 0 ? (
        <Button variant="secondary" onClick={() => setOpen("import")}>
          {t("accountDetail.actions.import")}
        </Button>
      ) : null}
      {withExport ? <ExportToolbarButton exportPath={`/api/accounts/${accountId}/export.xlsx`} /> : null}
      {movementForm != null ? (
        <ModalDrawer
          open={open === "movement"}
          onClose={close}
          title={t("accountDetail.actions.addMovement")}
          closeAriaLabel={t("common.close")}
        >
          {movementForm}
        </ModalDrawer>
      ) : null}
      {importSlots.length > 0 ? (
        <ModalDrawer
          open={open === "import"}
          onClose={close}
          title={t("accountDetail.import.sectionTitle")}
          closeAriaLabel={t("common.close")}
        >
          <AccountImportPanel accountId={accountId} slots={importSlots} />
        </ModalDrawer>
      ) : null}
    </>
  );
}
