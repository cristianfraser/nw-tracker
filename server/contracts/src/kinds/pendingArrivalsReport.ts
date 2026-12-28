/** The ingest apply report of money requested and not landed yet (`pending_arrivals`, server `pendingArrivals.ts`). */

/** What one apply did to the pending arrivals (`pending_arrivals`). */
export type PendingArrivalsApplyReport = {
  /** Requests written as new arrivals (`state` as stored: a first import may land or expire one at once). */
  written: { id: number; source_ref: string; expected_on: string; amount: number; currency: string; state: string }[];
  /** Arrivals the apply landed, with the movement that landed each. */
  landed: { id: number; movement_id: number | null }[];
  /** Arrivals a cancellation mail cancelled. */
  cancelled: { id: number; message_id: string }[];
  /** First import: requests whose expected day is long past with nothing that landed them (no notification). */
  expired: { id: number; source_ref: string; expected_on: string }[];
  /** Requests that name an account the app cannot resolve: nothing written, for a person. */
  requires_manual: { message_id: string; subject: string; reason: string }[];
  /**
   * Recent requests several payments may answer, or that share one (`paid_on`, the days of those payments), when it matters
   * which: none was landed, for a person.
   */
  ambiguous_payments: { id: number; from_label: string; expected_on: string; amount: number; currency: string; paid_on: string[] }[];
  /** Cancellations that name no arrival on file, or several, or one already landed: nothing changed. */
  unmatched_cancellations: { message_id: string; subject: string; reason: string }[];
  /** Arrivals two Chile bank days past their expected day that raised their notification now. */
  late_notified: { id: number; expected_on: string }[];
};
