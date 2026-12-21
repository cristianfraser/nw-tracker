import { Suspense } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { cn } from "../../cn";
import { VISIBLE_PANEL_SUBROUTES } from "./panelSubroutes";
import { PageTitleRow } from "../../components/layout/PageTitleRow";

export function ControlPanelLayout() {
  const { t } = useTranslation();

  return (
    <main>
      <PageTitleRow title={t("panel.layoutTitle")} />
      <nav className="flow-subnav" aria-label={t("panel.subnavAria")}>
        {VISIBLE_PANEL_SUBROUTES.map((route) => (
          <NavLink
            key={route.slug}
            to={route.slug}
            className={({ isActive }) => cn(isActive && "active")}
          >
            {t(route.labelKey)}
          </NavLink>
        ))}
      </nav>
      {/* A direct load of a tab keeps this heading and the tabs while the tab's chunk loads. */}
      <Suspense fallback={null}>
        <Outlet />
      </Suspense>
    </main>
  );
}
