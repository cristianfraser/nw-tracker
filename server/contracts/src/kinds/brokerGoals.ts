import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

const amount = z.number();

const goalBalanceSchema = z
  .object({
    /** The fund publish day the valuation is for. */
    closure_ymd: z.iso.date(),
    /** What the goal is worth: its shares and the cash in transit the broker counts. */
    accrued_value: amount,
    shares_value: amount,
    /** The broker's own share count and valuation per fund, summed over the goal's portfolios. */
    funds: z.array(z.object({ ticker: z.string().min(1), shares: z.number().nonnegative(), value: amount }).strict()),
    pending: z
      .object({
        /** Deposits received, not yet shares. */
        deposits: amount,
        /** Withdrawals asked for, their shares not sold yet. */
        withdrawals_to_sell: amount,
        /** Withdrawals sold, the cash not paid yet. */
        withdrawals_to_pay: amount,
      })
      .strict(),
  })
  .strict();

/**
 * The savings goals a broker states the person holds, each with its dated balance. One whole read: the
 * list and every goal's balance. The figures are the broker's own numbers, not rounded: a valor cuota is
 * a quotient of two of them. A goal whose balance could not be read says why, since only the server knows
 * whether it tracks that goal (then the read fails) or not (then it is a line of the sync log).
 */
export const brokerGoalsKind = defineIngestKind({
  kind: "broker.goals",
  schema_version: 1,
  description: "A broker's savings goals: each goal's name, kind, value and dated balance (shares per fund, cash in transit).",
  ref: "read",
  payload: z
    .object({
      broker: z.literal("fintual"),
      /** Of every amount here. */
      currency: z.literal("clp"),
      read_at: z.iso.datetime({ offset: true }),
      goals: z
        .array(
          z
            .object({
              goal_id: z.string().min(1).max(40),
              name: z.string().max(200),
              /** The broker's words for the kind of goal («apv» / «inbox» / «investment») and an APV's regime («a» / «b»). */
              goal_type: z.string().nullable(),
              regime: z.string().nullable(),
              /** The goal's value as the list of goals states it. */
              listed_value: amount,
              /**
               * Whether the list states each goal's value by itself (Fintual's API does): it can then be held to
               * the balance. The site's list takes its figures from the balances, so they prove nothing.
               */
              listed_by_itself: z.boolean(),
              balance: z.union([goalBalanceSchema, z.object({ not_read: z.string().min(1).max(500) }).strict()]),
            })
            .strict()
        )
        .max(200)
        .refine((gs) => new Set(gs.map((g) => g.goal_id)).size === gs.length, { message: "a goal is listed twice" }),
      /** What the person holds there of a kind the app does not value. */
      not_valued: z.array(z.object({ goal_id: z.string().min(1), name: z.string(), kind: z.string().min(1) }).strict()).max(200),
    })
    .strict(),
});

export type BrokerGoalsPayload = z.infer<typeof brokerGoalsKind.payload>;
export type BrokerGoal = BrokerGoalsPayload["goals"][number];
export type BrokerGoalBalance = z.infer<typeof goalBalanceSchema>;

/** `details` of an applied `broker.goals`. */
export type BrokerGoalsApplyDetails = {
  goals: number;
  tracked: number;
  /**
   * `written`: the figures moved what the app holds; `unchanged`: they are what it holds; `older_closure`: only
   * an older day's valores cuota were judged; `not_due`: no publish day is waited for at that hour (nothing
   * is written); `older_reading`: a later reading was applied already (nothing is written).
   */
  outcome: "written" | "unchanged" | "older_closure" | "not_due" | "older_reading";
  /** The fund publish day of the figures; null when nothing was judged. */
  publish_ymd: string | null;
  /** The valuation lines of the sync log. */
  changes: number;
  /** What the sync log says of goals the app does not value or track. */
  notes: string[];
};

/** Which of Fintual's goal families a goal is of: each has its own balance query, and an APV its own series. */
export type FintualGoalKind = "apv_a" | "apv_b" | "reserve" | "goal";

export function fintualGoalKind(goalType: string | null, regime: string | null): FintualGoalKind {
  const type = (goalType ?? "").toLowerCase();
  const reg = (regime ?? "").toLowerCase();
  if (type === "apv" && reg === "a") return "apv_a";
  if (type === "apv" && reg === "b") return "apv_b";
  if (type === "inbox") return "reserve"; // Reserva goals
  return "goal";
}
