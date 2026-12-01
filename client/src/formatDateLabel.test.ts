import { afterAll, describe, expect, it } from "vitest";
import i18n from "./i18n";
import {
  formatDateTimeLabel,
  formatDayWeekdayLabel,
  formatMonthYearShortLabel,
  formatWeekdayShort,
  formatYearMonthLabel,
} from "./formatDateLabel";

afterAll(async () => {
  await i18n.changeLanguage("es");
});

describe("formatYearMonthLabel", () => {
  it("names all twelve months in each language", async () => {
    const yearLabels = () =>
      Array.from({ length: 12 }, (_, i) => formatYearMonthLabel(`2026-${String(i + 1).padStart(2, "0")}`));
    // The exact Spanish labels the account-detail, flows and CC-chart tables printed before they
    // were routed through this helper.
    expect(yearLabels()).toEqual(
      ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"].map((m) => `${m} 2026`)
    );
    await i18n.changeLanguage("en");
    expect(yearLabels()).toEqual(
      ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].map((m) => `${m} 2026`)
    );
    await i18n.changeLanguage("es");
  });

  it("labels the month of a full ISO date", async () => {
    expect(formatYearMonthLabel("2026-12-31")).toBe("dic 2026");
    await i18n.changeLanguage("en");
    expect(formatYearMonthLabel("2026-12-31")).toBe("Dec 2026");
    await i18n.changeLanguage("es");
  });

  it("returns malformed input unchanged", () => {
    expect(formatYearMonthLabel("2026-13")).toBe("2026-13");
    expect(formatYearMonthLabel("garbage")).toBe("garbage");
  });
});

describe("formatMonthYearShortLabel", () => {
  it("formats YYYY-MM-DD and YYYY-MM to month + 2-digit year", () => {
    expect(formatMonthYearShortLabel("2016-12-31")).toBe("dic 16");
    expect(formatMonthYearShortLabel("2026-07")).toBe("jul 26");
  });

  it("follows the language", async () => {
    await i18n.changeLanguage("en");
    expect(formatMonthYearShortLabel("2016-12-31")).toBe("Dec 16");
    await i18n.changeLanguage("es");
  });

  it("returns non-date input unchanged (year granularity handled by caller)", () => {
    expect(formatMonthYearShortLabel("2026")).toBe("2026");
    expect(formatMonthYearShortLabel("2026-00-01")).toBe("2026-00-01");
  });
});

describe("formatDateTimeLabel", () => {
  it("renders local-time ISO date + HH:MM, language-independent", () => {
    const d = new Date(2026, 6, 9, 14, 5); // local time
    expect(formatDateTimeLabel(d)).toBe("2026-07-09 14:05");
  });
});

describe("formatDayWeekdayLabel", () => {
  it("names the day and its weekday, in the UI language", async () => {
    await i18n.changeLanguage("es");
    expect(formatDayWeekdayLabel("2026-10-30")).toBe("30 vie");
    expect(formatDayWeekdayLabel("2026-11-01")).toBe("1 dom");
    expect(formatDayWeekdayLabel("2024-02-29")).toBe("29 jue");
    await i18n.changeLanguage("en");
    expect(formatDayWeekdayLabel("2026-10-30")).toBe("30 Fri");
    await i18n.changeLanguage("es");
  });
});

describe("formatWeekdayShort", () => {
  it("reads the date's weekday as the month grids head their columns, in each language", async () => {
    // 2026-12-07 is a Monday, 2026-12-13 a Sunday.
    await i18n.changeLanguage("es");
    expect(["2026-12-07", "2026-12-09", "2026-12-11", "2026-12-13"].map(formatWeekdayShort)).toEqual(["lun", "mié", "vie", "dom"]);
    await i18n.changeLanguage("en");
    expect(["2026-12-07", "2026-12-09", "2026-12-11", "2026-12-13"].map(formatWeekdayShort)).toEqual(["Mon", "Wed", "Fri", "Sun"]);
  });
});
