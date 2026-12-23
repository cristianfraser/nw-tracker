import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMarkUsagePageNotFound } from "../usagePageTiming";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { LoadError } from "../components/ui/LoadError";
import { useMessageBoxStyle } from "../components/ui/messageBox";

/** Catch-all for unknown routes (typos, pages that do not exist): say so instead of a blank content area. */
export function NotFoundPage() {
  const { t } = useTranslation();
  const location = useLocation();
  useMarkUsagePageNotFound();
  // Where the box says it, the page does not say it again: its title and the way home stay.
  const boxed = useMessageBoxStyle() === "app";
  return (
    <main>
      <PageTitleRow title={t("notFound.title")} />
      <LoadError error={null} message={t("notFound.body", { path: location.pathname })} boxOnly />
      {boxed ? null : <p className="muted">{t("notFound.body", { path: location.pathname })}</p>}
      <p>
        <Link to="/">{t("notFound.backHome")}</Link>
      </p>
    </main>
  );
}
