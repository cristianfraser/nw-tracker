import { describe, expect, it } from "vitest";
import { INGEST_NOTICE_FACTS_MAX, INGEST_RUN_STEP_LINE_MAX, type StatementDividend } from "nw-tracker-contracts";
import { answerIsClean } from "./accionesRecorded.js";
import { dividendGapNotices } from "./dividendGaps.js";

const dividend = (date: string, symbol = "VTAAA"): StatementDividend => ({
  date,
  symbol,
  gross: 3.2,
  withholding: 0.48,
  net: 2.72,
  per_share: null,
  position_qty: null,
  record_date: null,
  withholding_rate_pct: null,
  withholding_jurisdiction: null,
  tax_country: null,
});

describe("dividend history gaps", () => {
  it("keeps a document with a gap unrecorded, so it is sent again when the payout arrives", () => {
    const row = { dividend: dividend("2024-01-31"), movement_id: null, already_recorded: false, conflict: null, waiting: null, outcome: null };
    expect(answerIsClean({ dividends: [{ ...row, history_gap: true }] })).toBe(false);
    expect(answerIsClean({ dividends: [{ ...row, movement_id: 1, history_gap: false }] })).toBe(true);
    expect(answerIsClean({ dividends: [{ ...row, waiting: "its mail", history_gap: false }] })).toBe(false);
  });

  it("is one notice, counting a dividend two documents print once", () => {
    expect(dividendGapNotices([])).toEqual([]);
    const [notice, ...rest] = dividendGapNotices([dividend("2024-04-30"), dividend("2024-01-31"), dividend("2024-04-30")]);
    expect(rest).toEqual([]);
    expect(notice!.subject).toBe("fintual");
    expect(notice!.text).toMatch(/^2 old Fintual dividend\(s\)/);
    expect(notice!.text).toContain("2024-01-31 VTAAA 2.72; 2024-04-30 VTAAA 2.72.");
    expect(notice!.facts).toEqual(["2024-01-31 VTAAA 2.72", "2024-04-30 VTAAA 2.72"]);
  });

  it("counts what does not fit the line a report carries", () => {
    const many = Array.from({ length: 400 }, (_, i) => dividend("2024-01-31", `VT${i}`));
    const [notice] = dividendGapNotices(many);
    expect(notice!.text.length).toBeLessThanOrEqual(INGEST_RUN_STEP_LINE_MAX);
    expect(notice!.text).toMatch(/; and \d+ more\.$/);
    // The facts are whole, or not stated at all.
    expect(notice!.facts).toHaveLength(400);
    const beyond = Array.from({ length: INGEST_NOTICE_FACTS_MAX + 1 }, (_, i) => dividend("2024-01-31", `VT${i}`));
    expect(dividendGapNotices(beyond)[0]).not.toHaveProperty("facts");
  });
});
