import type { ShownName } from "./flows.js";
/** One leg of a historical mirror pair (panel /panel/mirror-pairs). */
export interface MirrorLegDto {
  movement_id: number;
  account_id: number;
  account_name: string;
  kind_slug: string | null;
  occurred_on: string;
  /** Signed in `currency`: an outflow negative, an inflow positive. */
  amount: number;
  currency: string;
  units_delta: number | null;
  /** What names the row, as the flows lists name it; null when nothing describes it. */
  name: ShownName | null;
}

/** A leg that could take one side of an ambiguous pair instead of the offered one. */
export interface MirrorPairAlternative {
  leg: MirrorLegDto;
  gap_days: number;
  within_business_day_window: boolean;
  month_straddle: boolean;
}

/**
 * Why a pair cannot be converted as it stands (`mirrorLegFlowsConflict`): a leg is marked as a
 * refund of spending, a person linked one to a third row, or both legs carry a different one of something one transfer holds once.
 */
export type MirrorPairBlockedReason =
  | "refund_marked"
  | "conflicting_category"
  | "conflicting_note"
  | "conflicting_big_group"
  | "conflicting_pieces"
  | "conflicting_bill_link"
  | "conflicting_deposit_link"
  | "linked_to_other_deposit"
  | "conflicting_financing_link"
  | "conflicting_facturado_charge";

export interface MirrorPairCandidate {
  out: MirrorLegDto;
  in: MirrorLegDto;
  gap_days: number;
  within_business_day_window: boolean;
  /** One leg is month-precision (cuenta de ahorro): dates are conventional month-ends. */
  month_precision: boolean;
  month_straddle: boolean;
  /** Pair comes from an existing expense_deposit_links row (gastos match), not the heuristic. */
  linked: boolean;
  /** The link is one a person made. */
  linked_by_hand: boolean;
  /** The bank prints both legs as one traspaso of the client's: its competitors by amount do not count. */
  own_traspaso: boolean;
  /** One bank lists both legs and does not print them as one traspaso of the client's. */
  bank_prints_apart: boolean;
  out_candidate_count: number;
  in_candidate_count: number;
  /** Other outflows that could pair with this inflow, and other inflows for this outflow. */
  out_alternatives: MirrorPairAlternative[];
  in_alternatives: MirrorPairAlternative[];
  confidence: "high" | "ambiguous";
  /** The whole pesos of the deposit account's row, when the pair is only what a term deposit's renewal added or took out. */
  renewed_amount: number | null;
  /** Set when the pair cannot be converted until the user removes one of the legs' assignments. */
  blocked_reason: MirrorPairBlockedReason | null;
  /** The deposits a person linked the outflow to, when that is what blocks the pair: taking the link back frees it. */
  hand_linked_deposits: MirrorLegDto[];
}

export interface RejectedMirrorPair {
  out: MirrorLegDto;
  in: MirrorLegDto;
  created_at: string;
}

/** A transfer made from two rows; `out` and `in` are the rows as they were. */
export interface MergedMirrorPair {
  transfer_movement_id: number;
  out: MirrorLegDto;
  in: MirrorLegDto;
  created_at: string;
}

/** A transfer a person confirmed, with the other credits its withdrawal could be paired with instead, nearest first. */
export interface ConfirmedMirrorPair extends MergedMirrorPair {
  other_inflows: MirrorLegDto[];
}

/** Checking↔credit-card payment mirror: the "in" side is statement evidence, not a movement. */
export interface CcPaymentMirrorCandidateDto {
  out: {
    movement_id: number;
    account_id: number;
    account_name: string;
    occurred_on: string;
    amount_clp: number; // convention-ok: a peso checking debit paired with card payment evidence in pesos
    /** What names the debit, as the flows lists name it. */
    name: ShownName | null;
  };
  evidence: {
    cc_account_id: number;
    cc_account_name: string;
    statement_line_id: number | null;
    statement_id: number | null;
    pago_iso: string;
    amount_clp: number; // convention-ok: a peso checking debit paired with card payment evidence in pesos
    label: string;
  };
  skew_days: number;
  blocked: boolean;
  blocked_reason: string | null;
}

export interface CcPaymentMirrorRefDto {
  out_movement_id: number;
  statement_line_id?: number | null;
  statement_id?: number | null;
}

/** One end of a mirror route: the account money leaves or reaches. */
export interface MirrorRouteAccount {
  account_id: number;
  account_name: string;
}

/** The pairs of a section that move money along one route (from → to), in the section's order. */
export interface MirrorRouteGroup<P> {
  from: MirrorRouteAccount;
  to: MirrorRouteAccount;
  count: number;
  pairs: P[];
}

/** A panel section: its pair count and its pairs grouped by route (routes in first-pair order). */
export interface MirrorPairSection<P> {
  count: number;
  routes: MirrorRouteGroup<P>[];
}

/**
 * /panel/mirror-pairs, built by the server: high-confidence and ambiguous pairs, the blocked pairs
 * apart, convertible card payments (blocked ones left out), the pairs made automatically, each grouped by route; rejected pairs
 * as a flat list.
 */
export interface MovementMirrorCandidatesResponse {
  high: MirrorPairSection<MirrorPairCandidate>;
  ambiguous: MirrorPairSection<MirrorPairCandidate>;
  blocked: MirrorPairSection<MirrorPairCandidate>;
  cc_payments: MirrorPairSection<CcPaymentMirrorCandidateDto>;
  /** Transfers the app made by itself, newest first inside a route: each can be undone. */
  automatic: MirrorPairSection<MergedMirrorPair>;
  /** Transfers a person made from two rows, newest first inside a route: each can be undone. */
  confirmed: MirrorPairSection<ConfirmedMirrorPair>;
  rejected: RejectedMirrorPair[];
}

export interface MirrorPairRef {
  out_movement_id: number;
  in_movement_id: number;
}

/** A requested pair the conversion left alone: its legs' assignments conflict. */
export interface RefusedMirrorPair extends MirrorPairRef {
  reason: MirrorPairBlockedReason;
}
