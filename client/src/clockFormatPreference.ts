import { isUnitedStatesTimeZone } from "./numberFormatPreference";

/**
 * How the dashboard clocks write the time: 24-hour (`24h`, «14:05») or 12-hour (`12h`, «2:05 PM»).
 * Seeded once from the IANA timezone — the United States gets `12h`, everywhere else `24h` — then
 * the stored value is authoritative (changed from Settings, read through
 * `DisplayPreferencesContext`). Dates and timestamps elsewhere stay ISO 24-hour.
 */
export const CLOCK_FORMATS = ["24h", "12h"] as const;
export type ClockFormat = (typeof CLOCK_FORMATS)[number];

export const CLOCK_FORMAT_LS_KEY = "nw-tracker.clockFormat";

export function isClockFormat(v: unknown): v is ClockFormat {
  return v === "24h" || v === "12h";
}

export function clockFormatFromTimeZone(timeZone: string | null | undefined): ClockFormat {
  return isUnitedStatesTimeZone(timeZone) ? "12h" : "24h";
}

export function persistClockFormat(v: ClockFormat): void {
  try {
    localStorage.setItem(CLOCK_FORMAT_LS_KEY, v);
  } catch {
    /* ignore (private mode / node tests) */
  }
}

/** Stored value if present; otherwise derive from the timezone and persist the seed. */
export function readInitialClockFormat(): ClockFormat {
  try {
    const stored = localStorage.getItem(CLOCK_FORMAT_LS_KEY);
    if (isClockFormat(stored)) return stored;
  } catch {
    /* ignore (private mode / node tests) */
  }
  const derived = clockFormatFromTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  persistClockFormat(derived);
  return derived;
}

/** A clock time: «14:05» as is in `24h`; in `12h` «2:05» and its half of the day (`am` | `pm`). */
export function clockTimeParts(hm: string, format: ClockFormat): { time: string; half: "am" | "pm" | null } {
  if (format === "24h") return { time: hm, half: null };
  const m = /^(\d{2}):(\d{2})$/.exec(hm);
  if (!m) throw new Error(`clockTimeParts: no HH:MM time: ${hm}`);
  const h = Number(m[1]);
  return { time: `${h % 12 === 0 ? 12 : h % 12}:${m[2]}`, half: h < 12 ? "am" : "pm" };
}
