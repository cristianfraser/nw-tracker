/**
 * A broker's cash accounts, created from the first notification that states them. A mail-only
 * install has no account to book a broker's mail against, and the mail itself says which exist:
 * a «Compraste dólares» names the peso balance and the dollar wallet, a buy the wallet it paid
 * from. So the account a notification states is created before the batch is planned, empty,
 * through the panel's own creator with the identity the role triggers read
 * (`account_roles_identity_ai`): nothing here writes a role or a balance.
 *
 * A position is created by the importers from the first mail that names its ticker, whatever the
 * mail is: a buy states its shares, and a dividend or a sale states money that is booked while the
 * shares no purchase on file accounts for are recorded as missing (`positionOpeningHoldings.ts`).
 *
 * What a notification does not state is never created: the shares a split notice counts on a
 * position with no account, the bank account a deposit left. Those rows are refused with a code
 * ({@link BrokerPlanRefusalCode}).
 */
import type { BrokerNotification, BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { accountOrNull, brokerAdapter, type BrokerCurrency, type BrokerSlug } from "./brokerAdapter.js";
import { brokerNotificationIsBookable } from "./brokerNotifications.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { IngestRefusal } from "./ingestReceiver.js";

export type BrokerPlanRefusalCode = NonNullable<BrokerNotificationPlanRow["code"]>;

/** Efectivo: where the brokers' cash accounts sit (the bucket the owner's own are filed in). */
const BROKER_CASH_BUCKET_SLUG = "cash_savings";

/**
 * Each cash account's name and the panel category whose import key carries its role
 * (`import:panel|kind=<currency>|key=<category>`, the pairs of `account_roles_identity_ai`).
 */
const BROKER_CASH_IDENTITY: Record<BrokerSlug, Record<BrokerCurrency, { name: string; category: string }>> = {
  fintual: { clp: { name: "Fintual CLP", category: "fintual_clp" }, usd: { name: "Fintual USD", category: "fintual_usd" } },
  racional: { clp: { name: "Racional CLP", category: "clp" }, usd: { name: "Racional USD", category: "usd" } },
};

/**
 * The broker cash accounts a notification states exist, by what its kind means: a trade or a
 * dividend settles in the dollar wallet, a peso deposit lands in the peso balance, a dollar
 * purchase names both, a retiro left at the broker the peso balance. So does fund money that
 * passes through that balance: an investment paid from it, a deposit split over several goals, a
 * move between goals, a balance returned. Nothing for a kind that names no cash account of the
 * broker's (a retiro paid to a bank, a request, a split).
 */
export function brokerCashStatedBy(broker: BrokerSlug, n: BrokerNotification): BrokerCurrency[] {
  switch (n.kind) {
    case "buy":
    case "sell":
      return ["usd"];
    case "dividend":
      // Racional's dividend mail books nothing (it states the gross): only Fintual's names its wallet.
      return broker === "fintual" ? ["usd"] : [];
    case "deposit":
      return n.currency === "clp" || broker === "racional" ? ["clp"] : []; // convention-ok: a broker deposit mail is a peso deposit
    case "wallet_funded":
      return ["clp", "usd"]; // convention-ok: Fintual and Racional hold broker cash in pesos and dollars only
    case "withdrawal_paid":
      return n.paid_to === "broker_balance" ? ["clp"] : [];
    case "cash_returned":
      return n.goal_name == null ? ["clp"] : []; // convention-ok: Fintual's «saldo disponible» is pesos
    case "portfolio_buy":
      return broker === "racional" ? ["clp"] : []; // convention-ok: Racional's portfolios are bought with its peso balance
    case "goal_transfer":
      return ["clp"]; // convention-ok: Fintual moves pesos between goals
    case "goal_investment":
      return n.funded_from === "broker_balance" || (n.funded_from === "deposit" && (n.allocations?.length ?? 0) > 1) ? ["clp"] : []; // convention-ok: Fintual's fund goals are in pesos
    default:
      return [];
  }
}

export type BrokerAccountCreated = { name: string; import_key: string; account_id: number };

/** Create the broker cash accounts the batch's bookable notifications state and no account holds yet. */
export function ensureBrokerCashAccountsStated(broker: BrokerSlug, notifications: readonly BrokerNotification[]): BrokerAccountCreated[] {
  const stated = new Set<BrokerCurrency>();
  for (const n of notifications) {
    if (!brokerNotificationIsBookable(n)) continue;
    for (const currency of brokerCashStatedBy(broker, n)) stated.add(currency);
  }
  return ensureBrokerCashAccounts(broker, stated);
}

/** Create `broker`'s cash account in each of these currencies that no account holds yet. */
export function ensureBrokerCashAccounts(broker: BrokerSlug, currencies: Iterable<BrokerCurrency>): BrokerAccountCreated[] {
  const adapter = brokerAdapter(broker);
  const created: BrokerAccountCreated[] = [];
  for (const currency of [...new Set(currencies)].sort()) {
    if (accountOrNull(() => adapter.cashAccountId(currency)) != null) continue;
    const identity = BROKER_CASH_IDENTITY[broker][currency];
    // An account of that name without the role (a panel account filed under another key) is most
    // likely the broker's cash itself: a second one beside it would split the balance.
    const named = db.prepare(`SELECT id FROM accounts WHERE lower(trim(name)) = lower(?) LIMIT 1`).get(identity.name) as { id: number } | undefined;
    if (named) {
      throw new IngestRefusal(
        "undeclared_account",
        `account ${named.id} is named «${identity.name}» but does not hold the role broker_cash «${broker}|${currency}»: nothing is created beside it — give that account the role, or rename it if it is another account`
      );
    }
    const made = createPanelAccount({
      account: {
        account_type: currency === "usd" ? "usd_cash" : "clp_cash", // convention-ok: Fintual and Racional hold broker cash in pesos and dollars only
        name: identity.name,
        bucket_slug: BROKER_CASH_BUCKET_SLUG,
        category_slug: identity.category,
        exclude_from_group_totals: false,
      },
    });
    // The role comes from the import key's trigger: an account that did not get it would be created again on every send.
    if (accountOrNull(() => adapter.cashAccountId(currency)) !== made.account_id) {
      throw new Error(`${identity.name}: the created account ${made.account_id} does not hold broker_cash «${broker}|${currency}»`);
    }
    created.push({ name: identity.name, import_key: `import:panel|kind=${currency}|key=${identity.category}`, account_id: made.account_id });
  }
  return created;
}

/** The refusal of a split of a ticker no account holds: its shares predate the documents on file. */
export function positionHistoryMissing(brokerLabel: string, ticker: string, what: string): { requires_manual: string; code: BrokerPlanRefusalCode } {
  return {
    code: "position_history_missing",
    requires_manual:
      `no account holds ${ticker}, so this ${what} is of shares bought before the first ${brokerLabel} document on file: ` +
      `nothing is recorded — once a dividend, a sale or a purchase of ${ticker} creates the position, this mail books on the next run`,
  };
}
