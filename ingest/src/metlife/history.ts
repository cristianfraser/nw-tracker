/**
 * The cuotas older than the ones the portal lists by itself. «Mis dividendos históricos» (the mortgage's
 * «Mis Pagos» tab) opens on the last six months; its «Fecha inicio» and «Fecha hasta» fields ask for
 * any other days, by the day a cuota was paid, and the page then requests them itself. The reader
 * sets the fields and takes the answers it hears, as it does for every other one.
 *
 * - A field is set in one step (`fill`): emptied first, it makes the page ask for no day at all, and an
 *   error takes the place of the table and of the fields.
 * - The page asks for 50 rows at most and shows no next page, so a long history is read in windows
 *   that hold fewer. Moving to an older window passes through a wider range, whose answer is not kept.
 * - The answer the page opened with is always kept: it is the one that lists the cuota due.
 */
import type { Locator, Page } from "playwright-core";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { saveClaveUnicaDiagnostics } from "../claveUnica/login.js";
import { log } from "../log.js";
import { dismissOverlays } from "../overlays.js";
import type { MetlifeApiCall } from "./statement.js";

export type DayRange = { from: string; to: string };

/** Three years: 36 cuotas, and room for the ones paid late or twice in a month. */
const WINDOW_DAYS = 3 * 365;
const ANSWER_WAIT_MS = 30_000;
const POLL_MS = 500;

/** The windows to ask for beyond `listed` to have every day since `since`, newest first; none when it already does. */
export function historyWindows(since: string, listed: DayRange): DayRange[] {
  const out: DayRange[] = [];
  let to = listed.to;
  let reached = listed.from;
  while (since < reached) {
    const start = addDaysIso(to, -WINDOW_DAYS);
    const from = start > since ? start : since;
    out.push({ from, to });
    reached = from;
    to = addDaysIso(from, -1);
  }
  return out;
}

/** The days a history answer was asked for. */
export function askedRange(call: MetlifeApiCall): DayRange {
  const range = (call.requestBody as { dateRange?: Partial<DayRange> } | null)?.dateRange;
  const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDay(range?.from) || !isDay(range.to)) throw new Error("MetLife history: the page asked for its cuotas with no range of days");
  return { from: range.from, to: range.to };
}

async function dayField(page: Page, name: string): Promise<Locator> {
  for (const frame of page.frames()) {
    const field = frame.locator(`input[name="${name}"]`).first();
    if (await field.isVisible().catch(() => false)) return field;
  }
  throw new Error(`MetLife history: no «${name}» field on the page (${await saveClaveUnicaDiagnostics(page, "metlife-history")})`);
}

/** Sets one field and waits for the answer to the range the page should then ask for. `heard` grows as answers arrive. */
async function setDay(page: Page, heard: readonly MetlifeApiCall[], name: string, day: string, expected: DayRange): Promise<MetlifeApiCall> {
  await dismissOverlays(page, "MetLife", "metlife-history");
  const before = heard.length;
  await (await dayField(page, name)).fill(day.split("-").reverse().join("/"));
  const deadline = Date.now() + ANSWER_WAIT_MS;
  for (;;) {
    const answer = heard.slice(before).find((c) => {
      const asked = askedRange(c);
      return asked.from === expected.from && asked.to === expected.to;
    });
    if (answer?.status === 200) return answer;
    if (answer || Date.now() >= deadline) {
      const why = answer ? `answered ${answer.status}` : `gave no answer in ${ANSWER_WAIT_MS / 1000} s`;
      throw new Error(`MetLife history: the page ${why} for ${expected.from} to ${expected.to} (${await saveClaveUnicaDiagnostics(page, "metlife-history")})`);
    }
    await page.waitForTimeout(POLL_MS);
  }
}

/** The history answers that together list every cuota paid since `since`: `listed`, the page's own, and the older ones it is asked for. */
export async function takeHistorySince(page: Page, heard: readonly MetlifeApiCall[], listed: MetlifeApiCall, since: string): Promise<MetlifeApiCall[]> {
  const kept = [listed];
  const range = askedRange(listed);
  let to = range.to;
  for (const window of historyWindows(since, range)) {
    let answer = await setDay(page, heard, "Fecha inicio", window.from, { from: window.from, to });
    if (window.to !== to) answer = await setDay(page, heard, "Fecha hasta", window.to, window);
    to = window.to;
    kept.push(answer);
    log(`MetLife: cuotas paid from ${window.from} to ${window.to} taken`);
  }
  return kept;
}
