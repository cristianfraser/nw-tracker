import { useTranslation } from "../../i18n";
import { Tooltip } from "../ui/Tooltip";

/** Beside (or in place of) a billed total some of whose statements are not on file (the server's `incomplete` flags). */
export function FacturadoIncompleteMark() {
  const { t } = useTranslation();
  return (
    <Tooltip content={t("accountDetail.creditCard.facturadoIncompleteHint")}>
      <span className="muted">{t("accountDetail.creditCard.facturadoIncomplete")}</span>
    </Tooltip>
  );
}
