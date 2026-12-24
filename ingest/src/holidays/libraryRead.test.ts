import { describe, expect, it } from "vitest";
import { MISSING_PACKAGE_EXIT, PYTHON_SETUP_COMMAND, PythonPackageMissingError, libraryScriptFailure, readCalendarState, readWithinDays, writeCalendarState } from "./libraryRead.js";

describe("the calendar steps' shared state and script failures", () => {
  it("turns the missing-package status into a setup message naming the install command", () => {
    const failed = Object.assign(new Error("Command failed"), { code: MISSING_PACKAGE_EXIT });
    const out = libraryScriptFailure(failed, "exchange_calendars");
    expect(out).toBeInstanceOf(PythonPackageMissingError);
    expect((out as Error).message).toContain("exchange_calendars");
    expect((out as Error).message).toContain(PYTHON_SETUP_COMMAND);
  });

  it("leaves any other failure as it is", () => {
    const failed = Object.assign(new Error("Command failed"), { code: 1 });
    expect(libraryScriptFailure(failed, "holidays")).toBe(failed);
  });

  it("keeps each step's read apart: one step's write leaves the other's fields", () => {
    expect(readCalendarState()).toEqual({ last_read_at: null, last_check_month: null, sessions_read_at: null });
    writeCalendarState({ last_read_at: "2031-03-01T00:00:00.000Z", last_check_month: "2031-03" });
    writeCalendarState({ sessions_read_at: "2031-03-02T00:00:00.000Z" });
    writeCalendarState({ last_read_at: "2031-03-09T00:00:00.000Z" });
    expect(readCalendarState()).toEqual({ last_read_at: "2031-03-09T00:00:00.000Z", last_check_month: "2031-03", sessions_read_at: "2031-03-02T00:00:00.000Z" });
  });

  it("gates a read on its own last read", () => {
    const now = new Date("2031-03-09T00:00:00.000Z");
    expect(readWithinDays(null, now)).toBe(false);
    expect(readWithinDays("2031-03-03T00:00:00.000Z", now)).toBe(true);
    expect(readWithinDays("2031-03-01T00:00:00.000Z", now)).toBe(false);
  });
});
