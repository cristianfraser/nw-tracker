import { DashboardActivityBanner } from "./DashboardActivity";
import { DashboardClocks } from "./DashboardClocks";

/**
 * The phone's top strip, above the dashboard's tiles and outside its dimmed body
 * (`GroupInfoBase` `topStrip`): the clock line, then the activity banner while a condition is open
 * (docs/dashboard-mobile-redesign-plan.md phases 4 and 5). Each line is its own item on the page
 * grid and renders nothing when it has nothing to say, so an empty strip leaves no row. Not sticky:
 * it scrolls with the page under the fixed ticker.
 */
export function DashboardTopStrip() {
  return (
    <>
      <DashboardClocks variant="line" />
      <DashboardActivityBanner />
    </>
  );
}
