import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { isAboutPathname } from "../../dashboardPath";
import { useTranslation } from "../../i18n";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { ModalDrawer } from "../ui/ModalDrawer";
import { DEMO_TOUR_START_EVENT } from "./DemoTour";

type Props = {
  children: ReactNode;
};

/**
 * The sidebar's phone form: below 880 it is a left `ModalDrawer` opened by the edge tab, so focus
 * stays inside, Escape and a backdrop tap close it and the page behind is inert. It closes on a
 * route change (a nav link dismisses it), when the demo tour starts from its footer link, and when
 * the window widens past 880, where the sidebar is the plain column again. The demo's About page
 * has no tab: its dashboard button is the way in.
 */
export function MobileNavDrawer({ children }: Props) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const narrow = useIsNarrowViewport();
  /** The route it was opened on: open only while still on it. */
  const [openOn, setOpenOn] = useState<string | null>(null);
  if (!narrow && openOn != null) setOpenOn(null);
  useEffect(() => {
    const close = () => setOpenOn(null);
    window.addEventListener(DEMO_TOUR_START_EVENT, close);
    return () => window.removeEventListener(DEMO_TOUR_START_EVENT, close);
  }, []);

  if (!narrow) return <>{children}</>;
  const open = openOn === pathname;
  return (
    <>
      {isAboutPathname(pathname) ? null : (
        <button
          type="button"
          className="nav-drawer-tab"
          data-track="nav-menu"
          aria-label={t("sidebar.openMenu")}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpenOn(pathname)}
        >
          <span className="nav-drawer-tab__glyph" aria-hidden>
            ›
          </span>
        </button>
      )}
      <ModalDrawer
        open={open}
        onClose={() => setOpenOn(null)}
        presentation="drawer"
        side="left"
        ariaLabel={t("sidebar.mainNavAria")}
        className="nav-drawer"
      >
        {children}
      </ModalDrawer>
    </>
  );
}
