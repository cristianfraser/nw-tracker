import { CHECKING_PAGE_KIND_SLUGS } from "nw-tracker-contracts/dto/apiConstants";
import { CheckingAccountDetailPage } from "./accountDetail/CheckingAccountDetailPage";
import { CreditCardAccountDetailPage } from "./accountDetail/CreditCardAccountDetailPage";
import { DeptoAccountDetailPage } from "./accountDetail/DeptoAccountDetailPage";
import { isDeptoMortgageCategory, isDeptoPropertyCategory } from "./accountDetail/shared";
import { PositionAccountDetailPage } from "./accountDetail/PositionAccountDetailPage";
import { useAccountDetailPageData } from "./accountDetail/useAccountDetailPageData";
import { usePendingPositionGlanceShape } from "../components/account/PositionGlance";
import { isCreditCardAccountNavNode } from "../portfolioNavFromApi";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { LoadError } from "../components/ui/LoadError";
import { BlockProgress } from "../components/ui/BlockProgress";
import { resolveNavTreeLabel } from "../sidebarNavFromApi";

/**
 * The account kinds whose page is the checking page while the bundle is not in (the contracts'
 * list, which a server test holds to the server's rule). Once the bundle is in, the server's
 * `checking_glance` decides.
 */
const CHECKING_PAGE_CATEGORY_SLUGS: ReadonlySet<string> = new Set(CHECKING_PAGE_KIND_SLUGS);

export function AccountDetailPage() {
  const data = useAccountDetailPageData();
  const accountId = data.summary.account_id;
  // Every account that is not a card, a cash ledger, a property or a loan opens the position page
  // (server `position_glance`); while its bundle is pending the glance draws the rows of a glance
  // this session holds for it (`usePendingPositionGlanceShape`), else the guessed shape.
  const pendingShape = usePendingPositionGlanceShape(data.positionGlance === undefined ? accountId : 0);

  if (data.err) {
    return (
      <main>
        <LoadError
          error={data.loadError}
          line={data.err}
          title={data.navSelf ? resolveNavTreeLabel(data.navSelf) : ""}
        />
      </main>
    );
  }
  // Nothing says yet which page this account opens (the nav tree is late): its blank title, never
  // a guessed page that would swap for another.
  if (!data.kindKnown) {
    return (
      <main>
        <PageTitleRow title="" />
        <BlockProgress variant="window" />
      </main>
    );
  }
  const isCreditCard =
    data.summary.category_slug === "credit_card" || isCreditCardAccountNavNode(data.navSelf);
  if (isCreditCard) {
    return <CreditCardAccountDetailPage data={data} />;
  }
  // A cash ledger (checking, a broker's cash, a foreign-currency account): the server says so with
  // the bundle's head; before that its category, known from the placeholder, mounts the page at first paint.
  const isChecking =
    data.checkingGlance != null ||
    (data.checkingGlance === undefined && CHECKING_PAGE_CATEGORY_SLUGS.has(data.summary.category_slug ?? ""));
  if (isChecking) {
    return <CheckingAccountDetailPage data={data} />;
  }
  // A property or its mortgage: the category is known from the placeholder, so the page mounts at first paint.
  if (isDeptoPropertyCategory(data.summary.category_slug) || isDeptoMortgageCategory(data.summary.category_slug)) {
    return <DeptoAccountDetailPage data={data} />;
  }
  // The bundle is in and states no glance: the server sends one for every account that reaches here.
  if (data.positionGlance === null) {
    throw new Error(`Account ${accountId}: its bundle carries no position glance`);
  }
  return <PositionAccountDetailPage data={data} pendingShape={pendingShape} />;
}
