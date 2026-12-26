import { useTranslation } from "react-i18next";
import type { NoDataReason } from "../../api";
import { PageTitleRow } from "../layout/PageTitleRow";

/** A page of an install that has nothing to work it out from yet: its title and what is missing. */
export function NoDataYet({ title, reason }: { title: string; reason: NoDataReason }) {
  const { t } = useTranslation();
  return (
    <main>
      <PageTitleRow title={title} />
      <p className="muted">{t(`common.noDataYet.${reason}`)}</p>
    </main>
  );
}
