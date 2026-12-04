/**
 * The holiday calendars' names (`calendar.holidays.<key>` in the client's master.json): the key
 * every stored holiday carries, and the table that maps the library's English names to them. An
 * unknown name throws — a new holiday needs its key and an `es` + `en` entry in master.json first
 * (the client's `calendarHolidayNames.test.ts` holds the two lists equal).
 */
export const HOLIDAY_CALENDAR_CODES = ["chile", "nyse"] as const;
export type HolidayCalendarCode = (typeof HOLIDAY_CALENDAR_CODES)[number];

/**
 * The calendars a person's calendar surfaces can show, in the order they stack and list: the two stored
 * ones and the US banks' (the Federal Reserve's rules, `usBankCalendar.ts`; no stored rows). `person_holiday_calendars`
 * (migration 418) names the ones a person sees.
 */
export const HOLIDAY_DISPLAY_CALENDARS = ["chile", "nyse", "us_bank"] as const;
export type HolidayDisplayCalendar = (typeof HOLIDAY_DISPLAY_CALENDARS)[number];

const CHILE_NAMES: Readonly<Record<string, string>> = {
  "New Year's Day": "new_year",
  "Good Friday": "good_friday",
  "Holy Saturday": "holy_saturday",
  "Labor Day": "labour_day",
  "Navy Day": "navy_day",
  "National Indigenous Peoples Day": "indigenous_peoples_day",
  "Saint Peter and Saint Paul's Day": "saint_peter_and_paul",
  "Our Lady of Mount Carmel": "our_lady_of_mount_carmel",
  "Assumption Day": "assumption",
  "National Holiday": "national_holidays_extra_day",
  "Independence Day": "independence_day",
  "Army Day": "army_day",
  "Meeting of Two Worlds' Day": "meeting_of_two_worlds",
  "Reformation Day": "evangelical_churches_day",
  "All Saints' Day": "all_saints_day",
  "Immaculate Conception": "immaculate_conception",
  "Christmas Day": "christmas",
  "Bank Holiday": "bank_holiday",
  "National Population and Housing Census": "census_day",
};

const NYSE_NAMES: Readonly<Record<string, string>> = {
  "New Year's Day": "new_year",
  "Martin Luther King Jr. Day": "us_mlk_day",
  "Washington's Birthday": "us_washingtons_birthday",
  "Good Friday": "good_friday",
  "Memorial Day": "us_memorial_day",
  "Juneteenth National Independence Day": "us_juneteenth",
  "Independence Day": "us_independence_day",
  "Labor Day": "us_labor_day",
  "Thanksgiving Day": "us_thanksgiving",
  "Christmas Day": "christmas",
  "National Day of Mourning for former President George H. W. Bush": "us_bush_mourning",
  "National Day of Mourning for former President Jimmy Carter": "us_carter_mourning",
};

/** The US banks' extra days (the rest reuse the keys above: new_year, christmas, the us_* days). */
const US_BANK_ONLY_KEYS = ["us_columbus_day", "us_veterans_day"] as const;

/** Keys with no library name: the days of the committed election list and the seed's placeholder. */
const OTHER_KEYS = ["election_day", "primary_election_day", "market_closed"] as const;

/** Every key a stored holiday may carry. */
export const HOLIDAY_KEYS: readonly string[] = [...new Set([...Object.values(CHILE_NAMES), ...Object.values(NYSE_NAMES), ...US_BANK_ONLY_KEYS, ...OTHER_KEYS])].sort();

/** The key of a library holiday name; an «(observed)» day is the holiday it stands in for. Throws on an unknown name. */
export function holidayKeyOfLibraryName(calendar: HolidayCalendarCode, name: string): string {
  const base = name.replace(/ \(observed\)$/, "");
  const key = (calendar === "chile" ? CHILE_NAMES : NYSE_NAMES)[base];
  if (key == null) throw new Error(`holiday calendar ${calendar}: «${name}» has no key (add it to holidayNames.ts and master.json)`);
  return key;
}
