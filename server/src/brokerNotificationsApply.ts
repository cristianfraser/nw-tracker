import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import type { ReleasedArrivals } from "./brokerLineRelease.js";
import { fintualGoalNameKey, fintualGoalsNameMayMean, raiseFintualGoalNameAmbiguous, raiseFintualGoalNameUnconfirmed } from "./fintualNamedGoals.js";
import type {
  BrokerNotificationsApplyDetails,
  BrokerNotificationsPayload,
} from "nw-tracker-contracts";

import { brokerNotificationIsBookable, isHomeCurrencyWithdrawalRequest, notificationEventYmd, racionalFetchDecision } from "./brokerNotifications.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { isNamedTrade } from "./brokerBookedTrades.js";
import { recordBookedByDividendsAlone, recordDividendNames } from "./brokerInstruments.js";
import { listedTradesDue, recordBookedByListAlone, recordListedTradesOfMails } from "./brokerListedTrades.js";
import { applyFundNameLookups, carryOverBookedNames, recordFundNameTrade, settleFundNameContradictions, settleFundNameQuestions } from "./brokerFundNames.js";
import { applyFintualEmailMovementsWithIds, onlyDividendsSayTicker, onlyListSaysTicker, settleAndPlanFintualMails, tickerFromFundName } from "./fintualEmailImport.js";
import { learnGoalNamesFromCertificadoRows } from "./fintualCertificadoRows.js";
import { recordPaidWithdrawals, stampMailTimes } from "./fintualPaidWithdrawals.js";
import { judgeOverdueRetiros } from "./fintualSplitRetiros.js";
import { listOverdueUnconfirmedSyntheticRetiros } from "./fintualSyntheticRetiros.js";
import { settleDepositTieConditions } from "./depositLineTies.js";
import { reportUnlistedRetiros } from "./retiroUnlistedCondition.js";
import { applyRacionalEmailMovements, settleAndPlanRacionalMails } from "./racionalEmailImport.js";
import { brokerAdapter, brokerPlanRow, type BrokerSlug } from "./brokerAdapter.js";
import { brokerCleanThrough } from "./brokerReadCoverage.js";
import {
  bookIncomingWires,
  storeWithdrawalRequests,
  syncWithdrawalRequestArrivals,
  withdrawalRequestFromNotification,
} from "./incomingWires.js";
import { applyFintualPendingArrivals, notifyLatePendingArrivals } from "./pendingArrivals.js";
import { ensurePortfolioCaja } from "./racionalPortfolio.js";
import { racionalComisionCrawlDue } from "./racionalMovementsImport.js";
import { applyBrokerSplitNotifications } from "./brokerSplitNotifications.js";
import { pesosOrDollars } from "./ingestCurrencies.js";
import { endPerMailBrokerConditions, unrecognisedBrokerTemplates } from "./brokerMailUnclassified.js";
import { ensureBrokerCashAccountsStated } from "./brokerAccountsFromMail.js";
import { accountOrNull } from "./brokerAdapter.js";
import { reportPositionOpenings } from "./positionOpeningCondition.js";
import { settlePositionOpeningsAtCash } from "./positionOpeningHoldings.js";
import { reportCashOpenings } from "./cashOpeningCondition.js";
import { recordUnbookedCash, unbookedCashOfMails } from "./brokerUnbookedCash.js";
import { settleCashOpeningsOfBroker } from "./cashOpeningBalances.js";
import { settleFundSales } from "./fintualFundSales.js";
import { settleStateBonuses } from "./stateBonuses.js";
import { reportSplitNoticeDifferences } from "./splitNoticeCondition.js";

/**
 * `broker.notifications`: every money notification a broker sent, planned against the ledger
 * and written (a dry run is the ingest receiver's rollback) — the same plan and write the mail importers ran on the staged
 * scans. Re-sending the whole set is idempotent: what is already in the ledger plans as a
 * duplicate.
 */


/** How long after a goal's whole balance was asked for its paid retiro still answers the request. */
const TOTAL_RETIRO_PAID_WITHIN_DAYS = 7;

/** Notifications that describe no movement: requests and their cancellations (pending arrivals), splits. */
const NOT_MOVEMENTS = new Set<BrokerNotificationsPayload["notifications"][number]["kind"]>([
  "withdrawal_requested",
  "withdrawal_cancelled",
  "stock_split",
]);

/**
 * Fintual: movements from mail, its dollar withdrawal requests and the wires that pay them, and
 * the money requested and not landed yet (`pendingArrivals.ts`), which writes no movement.
 */
function applyFintualNotifications(payload: BrokerNotificationsPayload): BrokerNotificationsApplyDetails {
  const { broker, notifications } = payload;
  const accountsCreated = ensureBrokerCashAccountsStated(broker, notifications);
  // Before the plan, so what waited books in this same send: the names its dividend mails print beside a ticker, the
  // trades its own list states, the names whose trades are booked, and those a lookup settles.
  recordDividendNames(broker, notifications);
  recordListedTradesOfMails(broker, notifications);
  carryOverBookedNames(broker, notifications);
  const fundNamesResolved = applyFundNameLookups(payload, (name) => tickerFromFundName(name, notifications) != null);
  learnGoalNamesFromCertificadoRows(notifications);
  // A requested withdrawal is not a movement: a dollar one is kept until the wire's own mail
  // arrives, a peso one is a pending arrival until its paid retiro lands it.
  const { planned, covered } = settleAndPlanFintualMails(notifications.filter((n) => !NOT_MOVEMENTS.has(n.kind)));
  // A goal name two accounts carry, or that may be a tracked goal's, is a person's call, and says so in «Needs attention».
  for (const p of planned) {
    const goal = p.refused_goal ?? p.source.goal_name;
    if (p.code === "goal_name_unconfirmed" && goal != null) raiseFintualGoalNameUnconfirmed(goal, fintualGoalsNameMayMean(goal));
    if (p.code === "goal_name_ambiguous" && goal != null) raiseFintualGoalNameAmbiguous(goal, `A Fintual mail names the goal «${goal}», and more than one account carries that name.`);
  }
  const applied = applyFintualEmailMovementsWithIds(planned);
  const written = applied.written;
  recordPaidWithdrawals(notifications);
  recordUnbookedCash(broker, "mail", new Set(notifications.map((n) => n.message_id)), unbookedCashOfMails(planned));
  settleDepositTieConditions();
  settleFundNameQuestions(broker, planned.flatMap((p) => (p.requires_manual != null && p.unknown_fund ? [p.unknown_fund.name] : [])), notifications);
  // «Pediste un retiro total» prints no pesos: the paid retiro of that goal says them.
  for (const n of notifications) {
    if (n.kind !== "withdrawal_requested" || n.amount != null || n.goal_name == null) continue;
    const asked = notificationEventYmd(n);
    const paid = planned.some(
      (p) =>
        p.source.kind === "withdrawal_paid" &&
        p.requires_manual == null &&
        p.source.goal_name != null &&
        fintualGoalNameKey(p.source.goal_name) === fintualGoalNameKey(n.goal_name!) &&
        p.occurred_on >= asked &&
        daysBetweenIso(asked, p.occurred_on) <= TOTAL_RETIRO_PAID_WITHIN_DAYS
    );
    if (paid) covered.push(n);
  }
  const isCovered = new Set(covered.map((n) => n.message_id));
  // The mail's send time orders the movement within its day (`movement_event_times`): a
  // re-sent mail stamps the movement it matched too, and the earliest mail's time stays.
  const eventTimesStamped = stampMailTimes(planned, applied.movement_ids);
  // Before the names of the rows just booked are kept, which would say their tickers too.
  for (const { source, duplicate_of, requires_manual } of planned) {
    if (duplicate_of != null || requires_manual != null || !isNamedTrade(source)) continue;
    if (onlyDividendsSayTicker(source.fund_name)) recordBookedByDividendsAlone(broker, source.fund_name);
    else if (onlyListSaysTicker(source.fund_name)) recordBookedByListAlone(broker, source.fund_name);
  }
  // Again once each row has its mail: a reinvestment just booked by its dividend tells its name too.
  carryOverBookedNames(broker, notifications);
  for (const [index, { source }] of planned.entries()) {
    const movementId = applied.movement_ids[index];
    if (movementId != null && isNamedTrade(source)) recordFundNameTrade(broker, source.fund_name, movementId);
  }
  settleFundNameContradictions(broker);
  const requests = notifications
    .filter((n) => n.kind === "withdrawal_requested" && !isHomeCurrencyWithdrawalRequest(n) && brokerNotificationIsBookable(n))
    .map((n) => withdrawalRequestFromNotification(n, "fintual"));
  storeWithdrawalRequests(requests);
  const usdWithdrawals = bookIncomingWires();
  // The movement each paid retiro stands for (written, promoted or matched) is what lands its arrival.
  const paidMovementIds = applied.movement_ids.filter(
    (id, index): id is number => id != null && planned[index]!.source.kind === "withdrawal_paid"
  );
  settleStateBonuses();
  settleFundSales();
  const today = chileCalendarTodayYmd();
  reportUnlistedRetiros(judgeOverdueRetiros(today).unlisted);
  const pendingArrivals = notifyLatePendingArrivals(
    today,
    syncWithdrawalRequestArrivals(today, applyFintualPendingArrivals(notifications, paidMovementIds, today))
  );
  return {
    broker,
    planned: planned.map(brokerPlanRow),
    written,
    // Fintual sends no browser to fetch: an incomplete notification is for a human.
    incomplete: notifications
      .filter((n) => !brokerNotificationIsBookable(n) && !isCovered.has(n.message_id))
      .map((n) => ({ occurred_at: n.occurred_at, kind: n.kind, subject: n.subject })),
    ...(covered.length > 0 ? { covered: covered.map((n) => ({ occurred_at: n.occurred_at, kind: n.kind, subject: n.subject })) } : {}),
    fetch: null,
    overdue_synthetic_retiros: listOverdueUnconfirmedSyntheticRetiros(chileCalendarTodayYmd()).map((o) => ({
      movement_id: o.movement_id,
      paid_on: o.paid_on,
      amount_clp: o.amount_clp,
      deadline: o.deadline ?? null,
    })),
    usd_withdrawals: usdWithdrawals,
    ...(accountsCreated.length ? { accounts_created: accountsCreated } : {}),
    ...(fundNamesResolved.length ? { fund_names_resolved: fundNamesResolved } : {}),
    ...(planned.some((p) => (p.code === "fund_name_unanswered" || p.code === "fund_name_contradicted") && listedTradesDue(broker, p.source)) ? { listed_trades_wanted: true as const } : {}),
    event_times_stamped: eventTimesStamped,
    pending_arrivals: pendingArrivals,
  };
}

/** Racional: movements from mail, split notices, and whether the crawl must open. */
function applyRacionalNotifications(payload: BrokerNotificationsPayload): BrokerNotificationsApplyDetails {
  const { broker, notifications } = payload;
  const accountsCreated = ensureBrokerCashAccountsStated(broker, notifications);
  const released: ReleasedArrivals = new Map();
  let planned = settleAndPlanRacionalMails(notifications, released);
  // A portfolio's purchase not on file whose caja is not either: the mail states it.
  if (planned.some((p) => p.kind === "portfolio_cash" && p.to_account_id == null)) {
    const caja = ensurePortfolioCaja();
    if (caja != null) {
      accountsCreated.push(caja);
      planned = settleAndPlanRacionalMails(notifications, released);
    }
  }
  const written = applyRacionalEmailMovements(planned).inserted;
  recordUnbookedCash(broker, "mail", new Set(notifications.map((n) => n.message_id)), unbookedCashOfMails(planned));
  // A split notice records the split itself (`brokerSplitNotifications.ts`), not a movement.
  const splits = applyBrokerSplitNotifications(brokerAdapter(broker), notifications, true);
  return {
    broker,
    planned: [...planned.map(brokerPlanRow), ...splits.rows],
    written,
    // A Racional notification the server cannot book is the crawl's to describe, not a human's.
    incomplete: [],
    fetch: racionalFetchDecision(
      notifications,
      brokerCleanThrough("racional"),
      racionalComisionCrawlDue(),
      // A month after a portfolio's sale nothing else may ask for the list, and only its read shows that nothing followed.
      planned.flatMap((p) =>
        p.list_read_needed_from != null && p.list_read_needed_from <= chileCalendarTodayYmd()
          ? [`the portfolio bought on ${p.occurred_on} was sold: a read of the list from ${p.list_read_needed_from} on proves its shares`]
          : []
      )
    ),
    overdue_synthetic_retiros: [],
    usd_withdrawals: null,
    ...(accountsCreated.length ? { accounts_created: accountsCreated } : {}),
  };
}

/**
 * After a broker's batch is written: the positions it trades are held to their documents
 * (`positionOpeningHoldings.ts`), so a dividend or a sale of shares no purchase on file accounts
 * for leaves its recorded state, and a purchase that arrived closes one. The whole set of each
 * position's movements decides, so one send and the same mails over several sends end alike.
 */
export function settleBrokerPositionOpenings(broker: BrokerSlug): BrokerNotificationsApplyDetails["position_openings"] {
  const adapter = brokerAdapter(broker);
  const cash = (["clp", "usd"] as const).flatMap((c) => accountOrNull(() => adapter.cashAccountId(c)) ?? []); // convention-ok: Fintual and Racional hold broker cash in pesos and dollars only
  const rows = settlePositionOpeningsAtCash(cash);
  reportPositionOpenings([broker]);
  return rows
    .filter((r) => r.closed_at == null)
    .map((r) => ({ account_id: r.account_id, known_from_day: r.known_from_day, implied_units: r.basis === "implied" ? r.units : null }));
}

/**
 * After a broker's batch is written: its cash accounts are held to their documents
 * (`cashOpeningBalances.ts`), so money spent that no document on file brought in leaves its
 * recorded state, and a funding document that arrived shrinks or ends one.
 */
export function settleBrokerCashOpenings(broker: BrokerSlug): BrokerNotificationsApplyDetails["cash_openings"] {
  const rows = settleCashOpeningsOfBroker(broker);
  reportCashOpenings([broker]);
  return rows
    .filter((r) => r.closed_at == null)
    .map((r) => ({ account_id: r.account_id, currency: r.currency, first_day: r.first_day, implied_amount: r.basis === "implied" ? r.amount : null }));
}

const NOTIFICATION_HANDLERS: Record<BrokerSlug, (payload: BrokerNotificationsPayload) => BrokerNotificationsApplyDetails> = {
  fintual: applyFintualNotifications,
  racional: applyRacionalNotifications,
};

export function applyBrokerNotifications(payload: BrokerNotificationsPayload): BrokerNotificationsApplyDetails {
  // The brokers' cash accounts are pesos and dollars.
  for (const n of payload.notifications) {
    if (n.currency != null) pesosOrDollars(n.currency, `broker.notifications (${payload.broker})`);
  }
  const handled = NOTIFICATION_HANDLERS[payload.broker](payload);
  const openings = settleBrokerPositionOpenings(payload.broker);
  const cashOpenings = settleBrokerCashOpenings(payload.broker);
  reportSplitNoticeDifferences();
  const details = {
    ...handled,
    ...(openings != null && openings.length > 0 ? { position_openings: openings } : {}),
    ...(cashOpenings != null && cashOpenings.length > 0 ? { cash_openings: cashOpenings } : {}),
  };
  // The conditions of the time each unread mail was its own end here: the feeder's one notice lists them now.
  endPerMailBrokerConditions(payload.broker);
  if (payload.unclassified === undefined) return details;
  return { ...details, unrecognised_templates: unrecognisedBrokerTemplates(payload.unclassified) };
}
