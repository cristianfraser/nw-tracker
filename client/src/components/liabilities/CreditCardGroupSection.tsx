import { useTranslation } from "../../i18n";
import type { AccountCcInstallmentsResponse, CcGroupLanesResponse, NavTreeNodeDto } from "../../types";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { emptyCcGroupLanes } from "../../placeholders/ccGroupLanesPlaceholder";
import { loadableClass } from "../ui/Loadable";
import { PageGridTile } from "../layout/PageGridTile";
import { CcUpcomingPaymentsList } from "./CcUpcomingPaymentsList";
import { CreditCardGroupLanes } from "./CreditCardGroupLanes";
import {
  CreditCardDetalleSurface,
  CreditCardHistorialSurface,
  type CcSurfaceScope,
} from "./CreditCardLedgerSurfaces";

/**
 * The credit-card group page (`/liabilities/credit-card`), shaped like a card's own page instead of
 * the asset-group layout: the cards' lanes (server `ccGroupLanes.ts`), «Upcoming payments»
 * beside the summed «History» (the card page's chart over the merged ledger), then the monthly
 * detail. Each lane is in its card's currency; the sums and the merged ledger in the display unit. The Pasivos root keeps its own credit-card section (`LiabilitiesCreditCardGroupSection`).
 */
export function CreditCardGroupSection({
  portfolioGroup,
  navGroup,
  lanes,
  lanesLoading,
  lanesError,
  ccLedger,
  ccLedgerLoading,
}: {
  portfolioGroup: string;
  /** The group's nav node: its card leaves frame the lanes' rows until the first payload is in. */
  navGroup: NavTreeNodeDto | null | undefined;
  lanes: CcGroupLanesResponse | undefined;
  lanesLoading: boolean;
  /** The lanes request failed with no data to show: its message replaces the lanes and the list. */
  lanesError: string | null;
  ccLedger: AccountCcInstallmentsResponse;
  ccLedgerLoading: boolean;
}) {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const ccScope: CcSurfaceScope = { variant: "group", portfolioGroup };
  // Nothing drawn yet: the nav tree's frame (a held payload across a unit switch is `lanes`).
  const lanesData = lanes ?? emptyCcGroupLanes(displayUnit, navGroup);
  const lanesDim = lanesError == null && (lanesLoading || lanes == null);
  return (
    <>
      <PageGridTile id="cc-lanes" className={loadableClass(lanesDim)} aria-busy={lanesDim || undefined}>
        {lanesError != null ? <p className="error">{lanesError}</p> : <CreditCardGroupLanes data={lanesData} loading={lanesDim} framed={lanes == null} />}
      </PageGridTile>

      <PageGridTile id="cc-charts" className="chart-grid">
        <div className={loadableClass(lanesDim, "chart-grid__col")}>
          <div className="chart-panel-title-row">
            <h3 className="chart-panel-title">{t("groupPage.creditCardLanes.upcomingTitle")}</h3>
          </div>
          {lanesError != null ? <p className="error">{lanesError}</p> : <CcUpcomingPaymentsList data={lanesData} loading={lanesDim} />}
        </div>
        <CreditCardHistorialSurface
          ccLedger={ccLedger}
          scope={ccScope}
          loading={ccLedgerLoading}
          className="chart-grid__col"
        />
      </PageGridTile>

      <CreditCardDetalleSurface ccLedger={ccLedger} scope={ccScope} loading={ccLedgerLoading} />
    </>
  );
}
