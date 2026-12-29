import { FUND_NAME_QUESTION_REASONS, type FundNameQuestionReason } from "./dto/brokerFundNames.js";

/** What the server's document-replay scripts print before their JSON result: their stdout also carries the server's log. */
export const DOCUMENT_REPLAY_RESULT_PREFIX = "document-replay: result ";

/** The work folder of the replay a process belongs to: everything it writes is under it. */
export const DOCUMENT_REPLAY_WORK_ENV = "NW_REPLAY_INSIDE";

/** Why a broker's trade that was read is not booked: a closed list, so that no name passes for a reason (`waitingBrokerTrades.ts` in the server says what each means). */
export type WaitingTradeReason =
  | `fund_name:${FundNameQuestionReason}`
  | "list_row_not_booked"
  | "portfolio_purchase"
  | "mail_without_amount"
  | "mail_reason_unclear"
  | "mail_not_placed";
export const WAITING_TRADE_REASONS: readonly WaitingTradeReason[] = [
  ...FUND_NAME_QUESTION_REASONS.map((r) => `fund_name:${r}` as const),
  "list_row_not_booked",
  "portfolio_purchase",
  "mail_without_amount",
  "mail_reason_unclear",
  "mail_not_placed",
];
