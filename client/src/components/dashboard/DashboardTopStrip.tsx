import { DashboardActivityBanner } from "./DashboardActivity";

/**
 * The phone's top strip, above the dashboard's tiles and outside its dimmed body
 * (`GroupInfoBase` `topStrip`): the activity banner while a condition is open, and later the clock
 * line right above it (docs/dashboard-mobile-redesign-plan.md phases 4 and 5). Each line is its own
 * item on the page grid and renders nothing when it has nothing to say, so an empty strip leaves
 * no row. Not sticky: it scrolls with the page under the fixed ticker.
 */
export function DashboardTopStrip() {
  return (
    <>
      {/* The clock line goes here (phase 4). */}
      <DashboardActivityBanner />
    </>
  );
}
