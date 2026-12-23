import { useDashboardNotices } from "../../dashboardFold";
import { DashboardActivityBanner } from "./DashboardActivity";
import { DashboardClocks } from "./DashboardClocks";
import styles from "./DashboardTopStrip.module.css";

/**
 * The phone's top strip, above the dashboard's tiles and outside its dimmed body
 * (`GroupInfoBase` `topStrip`): the clock line, then the activity banner while a condition is open
 * (docs/history/dashboard-mobile-redesign-plan.md phases 4 and 5). One item on the page grid, out to the
 * window's edges, its lines glued together; each renders nothing when it has nothing to say, and an
 * empty strip leaves no row. Not sticky: it scrolls with the page under the fixed ticker.
 */
export function DashboardTopStrip() {
  const notices = useDashboardNotices();
  return (
    <div className={styles.strip}>
      <DashboardClocks variant="line" />
      {notices ? <DashboardActivityBanner /> : null}
    </div>
  );
}
