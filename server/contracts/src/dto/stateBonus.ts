/** A deposit of an APV régimen A that may be the State's bonus: the person says whether it is (`PUT /api/accounts/:id/state-bonus/:movementId`). */
export type StateBonusQuestionDto = {
  movement_id: number;
  account_id: number;
  account_name: string;
  occurred_on: string;
  amount: number;
  currency: string;
  /** The person said it is their own money, and a document names it as the bonus since. */
  contradicted: boolean;
};

/** One deposit of an APV régimen A. */
export type ApvDeposit = {
  movement_id: number;
  occurred_on: string;
  amount: number;
  currency: string;
  is_bonus: boolean;
  /** Who said so: the person, a document that names the bonus, or nobody (booked as the person's own money). */
  said_by: "person" | "document" | null;
  /** The app asks about it under «Needs attention». */
  asked: boolean;
  /** Paid from an account on file, so it is no bonus while that stands. */
  paid_from_account: boolean;
};

/** `GET /api/accounts/:id/state-bonus`, newest first; no rows where the account is no APV régimen A. */
export type ApvDepositsResponse = { deposits: ApvDeposit[] };
