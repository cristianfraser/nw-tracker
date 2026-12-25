/**
 * The bodies of Fintual's fund mails: pesos invested in goals («Invertimos tu depósito», «Invertimos tu
 * plata en …», «Invertimos tu beneficio …»), moved between them («Movimos $ …»), paid out («Te
 * transferimos $ …») and deposits only announced.
 *
 * The stored text holds the mail's text part and its HTML part, the same words twice: the investment is
 * read from the first copy that prints its lines. What the mail states about itself must agree (the
 * lines add up to its total, a goal's to its subtotal), else it is a misread and throws. A body with no
 * line leaves the event incomplete.
 */
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { parseChileanNumber, type GoalAllocation } from "nw-tracker-contracts";
import { chileWallClockIso, decimalString, goalNameFromPrinted, yearlessSpanishDate } from "./mailFields.js";

const PESOS = String.raw`\$\s*(\d{1,3}(?:\.\d{3})*)(?!\d)`;

/** The APV régimen a printed goal name ends in («… APV-A»). */
export function apvRegimeOf(goal: string): "a" | "b" | null {
  const m = /\bAPV-([AB])$/i.exec(goal);
  return m ? (m[1]!.toLowerCase() as "a" | "b") : null;
}

/** Where an investment's lines start, whatever the year's wording. */
const LINES_START =
  /(?:se distribuy[óo] as[íi]|se distribuyeron (?:as[íi]|de la siguiente forma)|se invirtieron de la siguiente forma|del beneficio del Estado en tu APV-([AB]) as[íi])\s*:?/giu;
/** Where they end: the closing words, the next copy of the mail, or its next part. */
const LINES_END = /Todo esto corresponde|Fintual|Si te qued[óo]|Si tienes|Recuerda|Puedes ver|--\S|Content-Type|Hola\s/iu;

/** «Fondo Mutuo <fund> (serie S) : $ X (cuotas: N)» (until mid 2019) or «$ X [al] Fondo Mutuo <fund> Serie S: N cuotas». */
const LINE = new RegExp(
  String.raw`Fondo Mutuo ([^:$()]+?)\s*(?:\(serie (\w+)\)\s*)?:\s*${PESOS}\s*\(cuotas:\s*(\d[\d.,]*)\)` +
    `|${PESOS}` +
    String.raw`\s*(?:al )?Fondo Mutuo ([^:$()]+?)\s+Serie (\w+)\s*:\s*(\d[\d.,]*) cuotas`,
  "giu"
);

/** What stands before a line: its goal, with the goal's subtotal when printed; empty for a goal's next fund. */
function goalHeader(raw: string): { name: string; subtotal: number | null } | null {
  let text = raw.trim();
  let before;
  do {
    before = text;
    text = text.replace(/^[-.:·•\s]+/, "").replace(/[-:·•\s]+$/, "");
  } while (text !== before);
  const sub = new RegExp(String.raw`^(.*?)\s*\(${PESOS}\)$`, "u").exec(text);
  const name = goalNameFromPrinted(sub ? sub[1]! : text);
  return name === "" ? null : { name, subtotal: sub ? parseChileanNumber(sub[2]!) : null };
}

function allocationsOf(snippet: string): GoalAllocation[] | null {
  for (const start of snippet.matchAll(LINES_START)) {
    const from = start.index + start[0].length;
    const rest = snippet.slice(from);
    const end = LINES_END.exec(rest);
    const text = end ? rest.slice(0, end.index) : rest;
    const lines = [...text.matchAll(LINE)];
    if (lines.length === 0) continue;
    // The State's 2025 mail prints the goal without the régimen its sentence states: every other mail prints both.
    const statedRegime = start[1]?.toUpperCase() ?? null;
    const out: GoalAllocation[] = [];
    let goal: { name: string; subtotal: number | null } | null = null;
    let sum = 0;
    let at = 0;
    const closeGoal = () => {
      if (goal?.subtotal != null && goal.subtotal !== sum) throw new Error(`Fintual investment mail: the lines of a goal add up to ${sum}, the mail says ${goal.subtotal}`);
      sum = 0;
    };
    for (const l of lines) {
      const header = goalHeader(text.slice(at, l.index));
      at = l.index + l[0].length;
      if (header) {
        closeGoal();
        goal = statedRegime && !apvRegimeOf(header.name) ? { ...header, name: `${header.name} APV-${statedRegime}` } : header;
      }
      const old = l[1] != null;
      const amount = parseChileanNumber(old ? l[3]! : l[5]!);
      sum += amount;
      out.push({
        goal_name: goal?.name ?? null,
        fund_name: (old ? l[1]! : l[6]!).trim(),
        serie: (old ? l[2] : l[7])?.toUpperCase() ?? null,
        apv_regime: goal ? apvRegimeOf(goal.name) : null,
        amount,
        units: decimalString(old ? l[4]! : l[8]!),
      });
    }
    closeGoal();
    return out;
  }
  return null;
}

export type FundMailFields = {
  amount?: number;
  currency?: "clp"; // convention-ok: Fintual's fund goals are in pesos
  units?: string;
  goal_name?: string;
  goal_apv_regime?: "a" | "b";
  to_goal_name?: string;
  allocations?: GoalAllocation[];
  funded_from?: "deposit" | "broker_balance" | "state_bonus";
  executed_on?: string;
  executed_at?: string;
  paid_to?: "bank" | "fintual";
  destination_account?: string;
};

function goalFields(printed: string): Pick<FundMailFields, "goal_name" | "goal_apv_regime"> {
  const name = goalNameFromPrinted(printed);
  const regime = apvRegimeOf(name);
  return { ...(name ? { goal_name: name } : {}), ...(regime ? { goal_apv_regime: regime } : {}) };
}

/** A day printed with no year in a mail sent on or after it. */
function dayBeforeMail(date: string, weekday: string | undefined, day: string, month: string): string | null {
  const sent = new Date(date);
  return Number.isNaN(sent.getTime()) ? null : yearlessSpanishDate(chileDayOf(sent), { weekday, day, month }, "on_or_before");
}

/** An investment mail: its lines, the total they add up to, the day (and minute) it was made. */
export function fundInvestment(funded_from: "deposit" | "broker_balance" | "state_bonus", snippet: string, date: string): FundMailFields {
  const out: FundMailFields = { currency: "clp", funded_from };
  const allocations = allocationsOf(snippet);
  if (!allocations) return out;
  const total = allocations.reduce((sum, a) => sum + a.amount, 0);
  const stated = new RegExp(String.raw`(?:tus|tu dep[óo]sito de|invertimos)\s+${PESOS}`, "iu").exec(snippet);
  if (stated && parseChileanNumber(stated[1]!) !== total) {
    throw new Error(`Fintual investment mail: its lines add up to ${total}, the mail says ${parseChileanNumber(stated[1]!)}`);
  }
  // «El jueves 15 de diciembre a las 12:34», or «El día 15 de diciembre» with no minute.
  const when = /\bEl (?:d[íi]a|(\p{L}+)) (\d{1,2}) de (\p{L}+)(?: a las (\d{1,2}):(\d{2}))?/iu.exec(snippet);
  const day = when ? dayBeforeMail(date, when[1], when[2]!, when[3]!) : null;
  const at = day && when![4] ? chileWallClockIso(day, Number(when![4]), Number(when![5])) : null;
  return { ...out, allocations, amount: total, ...(day ? { executed_on: day } : {}), ...(at ? { executed_at: at } : {}) };
}

/** The cuotas a retiro or a move sold: only when every copy of the mail prints the one same count. */
function soldUnits(snippet: string): string | null {
  // «(12,3456 cuotas)», «equivalente a 12,3456 cuotas», «(serie A): 1.234,5678 cuotas»; «equivalentes a 1234.5678 cuotas» has a decimal dot.
  const counts = new Set([...snippet.matchAll(/(?:\(|equivalentes? a\s+|\(serie \w+\):\s*)(\d[\d.,]*)\s*cuotas\b/gi)].map((m) => decimalString(m[1]!)));
  return counts.size === 1 ? [...counts][0]! : null;
}

/**
 * A retiro paid: «Te transferimos $ X» (until 2025-10), «Pagamos tu retiro de <goal>», and in 2020 «Te
 * depositamos $ X», whose mail prints no destination account. The pesos are in the subject or the
 * body; a goal invested in several funds prints several counts, and then none is taken.
 */
export function paidRetiro(printed: { goal?: string; amount?: string }, snippet: string): FundMailFields {
  const body = new RegExp(String.raw`(?:Pagamos tu retiro de|Te transferimos(?: los)?)\s*${PESOS}`, "iu").exec(snippet);
  const goal =
    printed.goal ??
    /nos pediste un retiro desde tu objetivo\s+(.+?)\s*\.\s+El retiro/iu.exec(snippet)?.[1] ??
    /nos pediste retirar del objetivo:\s*["“]([^"”]+)["”]/iu.exec(snippet)?.[1];
  const amount = printed.amount ?? body?.[1];
  const units = soldUnits(snippet);
  const paidTo = /disponibles? para invertir en Fintual/i.test(snippet)
    ? ("fintual" as const)
    : /cuenta de banco|Destino Cuenta|La transferencia se hizo a la cuenta/i.test(snippet)
      ? ("bank" as const)
      : null;
  // The account the pesos went to, which is not always the corriente.
  const destination = /(?:Destino Cuenta|La transferencia se hizo a la cuenta)\s+(\d+)\b/i.exec(snippet);
  return {
    ...(goal ? goalFields(goal) : {}),
    ...(amount ? { amount: parseChileanNumber(amount), currency: "clp" as const } : {}),
    ...(units ? { units } : {}),
    ...(paidTo ? { paid_to: paidTo } : {}),
    ...(destination ? { destination_account: destination[1]! } : {}),
  };
}

/** «Movimos $ X a <goal>»: the goal they left and its cuotas are in the body, which prints none for the goal they went to. */
export function goalMove(amount: string, to: string, snippet: string): FundMailFields {
  const toGoal = goalNameFromPrinted(to);
  const from = /nos pediste un movimiento desde tu objetivo\s+(.+?)\s*\.\s+El movimiento/iu.exec(snippet)?.[1];
  // «desde tu objetivo <A> a <B>»: B is the subject's.
  const ends = from ? goalNameFromPrinted(from) : "";
  const goal = toGoal && ends.endsWith(` a ${toGoal}`) ? ends.slice(0, -` a ${toGoal}`.length) : "";
  const units = soldUnits(snippet);
  return {
    amount: parseChileanNumber(amount),
    currency: "clp",
    ...(goal ? goalFields(goal) : {}),
    ...(toGoal ? { to_goal_name: toGoal } : {}),
    ...(units ? { units } : {}),
  };
}

/** A deposit announced: the pesos from the subject or the body, and the goal it was assigned to. It came the day of its mail. */
export function announcedDeposit(printed: { amount?: string; goal?: string }, snippet: string): FundMailFields {
  const body = new RegExp(
    String.raw`(?:Se asignaron|Tu dep[óo]sito de|recibimos tu transferencia de|Recibimos un dep[óo]sito (?:tuyo de|por)|Pediste traspasar|por)\s*${PESOS}`,
    "iu"
  ).exec(snippet);
  const amount = printed.amount ?? body?.[1];
  return {
    ...(amount ? { amount: parseChileanNumber(amount), currency: "clp" as const } : {}),
    ...(printed.goal ? goalFields(printed.goal) : {}),
  };
}
