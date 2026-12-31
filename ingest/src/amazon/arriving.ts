/**
 * Amazon's arrival promise as it prints it, in a mail and on the track page alike: «Arriving
 * January 8», «Arriving January 8 - January 12», «Arriving January 8 - 12». No year (the next such
 * day on or after `todayYmd`, `readDeliveryDate`). Null when the text holds no such phrase: «Arriving
 * tomorrow», «Now expected …» and the like are not guessed at.
 */
import { readDeliveryDate, type DeliveryDate } from "nw-tracker-contracts";

const ENGLISH_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function monthOf(name: string): number | null {
  const i = ENGLISH_MONTHS.indexOf(name.toLowerCase());
  return i < 0 ? null : i + 1;
}

export function readAmazonArriving(text: string, todayYmd: string): DeliveryDate | null {
  const m = /\bArriving:? ([A-Z][a-z]+) (\d{1,2})(?: ?[-–] ?(?:([A-Z][a-z]+) )?(\d{1,2}))?(?!\d)/.exec(text);
  if (!m) return null;
  const month = monthOf(m[1]!);
  if (month == null) return null;
  const from = { day: Number(m[2]), month };
  if (m[4] == null) return readDeliveryDate({ kind: "yearless", date: from }, todayYmd);
  const toMonth = m[3] ? monthOf(m[3]) : month;
  if (toMonth == null) return null;
  return readDeliveryDate({ kind: "range", from, to: { day: Number(m[4]), month: toMonth } }, todayYmd);
}
