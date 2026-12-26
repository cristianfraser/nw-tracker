import { useTranslation } from "react-i18next";
import type { MissingData } from "../../api";
import { PageTitleRow } from "../layout/PageTitleRow";

/** A page of an install that has nothing to work it out from yet: its title and what is missing. */
export function NoDataYet({ title, missing }: { title: string; missing: MissingData }) {
  const { t } = useTranslation();
  return (
    <main>
      <PageTitleRow title={title} />
      <p className="muted">{t(missing.key, missing.params)}</p>
    </main>
  );
}
