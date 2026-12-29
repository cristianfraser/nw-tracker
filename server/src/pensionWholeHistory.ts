/**
 * The years of a pension account at earlier fund managers, read from certificates that cover the member's whole
 * life: one stay after another, each in its own manager's units, joined by the change that sold them all and
 * bought the next manager's. Pure: the caller reads the prices.
 *
 * It is proven or it is not used. Every row must carry the official price of exactly one manager, every earlier
 * stay must end with no units left, and one departure must meet one arrival at each change. What cannot be proven
 * is said in words, and the account opens with a balance instead (`pensionAccountCertificatesApply.ts`).
 */
import { daysBetweenIso, type PensionContribution, type PensionMovement } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./matching/windows.js";
import {
  ARRIVAL_CODE,
  certificateRowPriceWindow,
  CONTRIBUTION_CODE,
  CUOTA_TOLERANCE,
  DEPARTURE_CODE,
  type DatedCertificateRow,
  firstVisibleDayOfValue,
  shapePensionLedgerRows,
  type ShapedLedgerRow,
  signedCuotas,
} from "./pensionLedgerShape.js";

export type WholeHistoryStay = {
  afp: string;
  fund: string;
  from_day: string;
  arrived_cuotas: number | null;
  sold_on: string | null;
  sold_cuotas: number | null;
  /** The ledger rows of an earlier stay; the present one's are read as any account's. */
  rows: ShapedLedgerRow[];
};

export type WholeHistory = { stays: WholeHistoryStay[] };

export type WholeHistoryInput = {
  manager: string;
  /** The month the certificates start in, and the day the member joined the pension system. */
  fromPeriod: string;
  joinedOn: string;
  rows: readonly PensionMovement[];
  contributions: readonly PensionContribution[];
  /** The managers whose official value of the fund was this price on a day of the window. */
  managersAt: (fund: string, valor: number, fromDay: string, beforeDay: string) => readonly string[];
  /** A manager's price of a fund as the account shows it, whole. */
  displayOf: (afp: string, fund: string) => readonly { day: string; unit_value: number }[];
};

/** Why the certificates do not prove the member's whole life. */
export class NotWhole extends Error {}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const { daysAfter: MAX_TRANSIT_DAYS, toleranceFraction: MAX_MARKET_MOVE } = MATCH_WINDOWS.pension_manager_transfer;

type Placed = DatedCertificateRow & { afp: string; day: string };

/** Whether the certificates start before the member's first month in the system. */
export const startsBeforeJoining = (fromPeriod: string, joinedOn: string) => fromPeriod <= joinedOn.slice(0, 7);

/**
 * The stays, the present one last; null when the member was never at another manager. Throws {@link NotWhole}
 * when the certificates do not prove them.
 */
export function readWholeHistory(input: WholeHistoryInput): WholeHistory | null {
  const { manager } = input;
  if (!startsBeforeJoining(input.fromPeriod, input.joinedOn)) {
    throw new NotWhole(`the certificates start in ${input.fromPeriod} and the member joined the pension system on ${input.joinedOn}`);
  }
  const moving = input.rows.filter((r) => r.cuotas > 0);
  if (!moving.some((r) => r.code === ARRIVAL_CODE)) return null;
  const placed: Placed[] = [];
  for (const r of moving) {
    const p = place(input, r);
    if (p !== null) placed.push(p);
  }

  const moves = placed
    .filter((r) => r.code === ARRIVAL_CODE || r.code === DEPARTURE_CODE)
    .sort((a, b) => a.day.localeCompare(b.day) || b.code.localeCompare(a.code));
  const lastArrival = moves.map((m) => m.code).lastIndexOf(ARRIVAL_CODE);
  // An arrival whose price is not published yet: judged again once it is.
  if (lastArrival < 0 || moving.filter((r) => r.code === ARRIVAL_CODE).length > moves.filter((r) => r.code === ARRIVAL_CODE).length) {
    throw new NotWhole("the price of an arrival from another manager is not published yet");
  }
  const changes: { out: Placed; in: Placed }[] = [];
  for (let i = 0; i <= lastArrival; i += 2) {
    const [out, arrived] = [moves[i], moves[i + 1]];
    if (out?.code !== DEPARTURE_CODE || arrived?.code !== ARRIVAL_CODE) {
      const odd = out?.code === ARRIVAL_CODE ? out : arrived ?? out!;
      throw new NotWhole(`on ${odd.day} «${odd.description}» does not follow one departure with one arrival`);
    }
    const days = daysBetweenIso(out.day, arrived.day);
    if (out.afp === arrived.afp || days < 0 || days > MAX_TRANSIT_DAYS || Math.abs(arrived.pesos - out.pesos) > out.pesos * MAX_MARKET_MOVE + 1) {
      throw new NotWhole(`what left AFP ${out.afp.toUpperCase()} on ${out.day} is not what reached AFP ${arrived.afp.toUpperCase()} on ${arrived.day}`);
    }
    changes.push({ out, in: arrived });
  }
  const last = changes.at(-1)!;
  if (last.in.afp !== manager) throw new NotWhole(`the last arrival is at AFP ${last.in.afp.toUpperCase()}, not at AFP ${manager.toUpperCase()}`);

  const others = placed.filter((r) => r.code !== ARRIVAL_CODE && r.code !== DEPARTURE_CODE);
  const taken = new Set<Placed>();
  const stays = changes.map(({ out }, i): WholeHistoryStay => {
    const arrived = changes[i - 1]?.in ?? null;
    if (arrived && (arrived.afp !== out.afp || arrived.fund !== out.fund)) {
      throw new NotWhole(`what reached AFP ${arrived.afp.toUpperCase()}'s fund ${arrived.fund} on ${arrived.day} left AFP ${out.afp.toUpperCase()}'s fund ${out.fund} on ${out.day}`);
    }
    const own = others.filter((r) => r.afp === out.afp && r.day <= out.day && (arrived === null || r.day >= arrived.day));
    for (const r of own) taken.add(r);
    const left = own.reduce((t, r) => t + signedCuotas(r), arrived?.cuotas ?? 0) - out.cuotas;
    if (own.some((r) => r.fund !== out.fund)) throw new NotWhole(`the account held more than one fund at AFP ${out.afp.toUpperCase()}`);
    if (Math.abs(left) >= CUOTA_TOLERANCE) throw new NotWhole(`${round4(left)} cuotas of AFP ${out.afp.toUpperCase()} are left unexplained when the balance left it on ${out.day}`);
    const rows = shapedRows(own);
    return {
      afp: out.afp,
      fund: out.fund,
      from_day: arrived?.day ?? rows[0]?.occurred_on ?? out.day,
      arrived_cuotas: arrived?.cuotas ?? null,
      sold_on: out.day,
      sold_cuotas: out.cuotas,
      rows,
    };
  });
  const stray = others.find((r) => !taken.has(r) && !(r.afp === manager && r.day >= last.in.day));
  if (stray) throw new NotWhole(`«${stray.code} ${stray.description}» of ${stray.day} is AFP ${stray.afp.toUpperCase()}'s, outside the member's time there`);
  for (const r of taken) if (r.code === CONTRIBUTION_CODE) requireContribution(r, input.contributions);
  return {
    stays: [...stays, { afp: manager, fund: last.in.fund, from_day: last.in.day, arrived_cuotas: last.in.cuotas, sold_on: null, sold_cuotas: null, rows: [] }],
  };
}

function shapedRows(rows: readonly Placed[]): ShapedLedgerRow[] {
  try {
    return shapePensionLedgerRows(rows).rows;
  } catch (err) {
    throw new NotWhole(err instanceof Error ? err.message : String(err));
  }
}

/** Whose row it is and the day its price showed; null for one of the present manager's still without a published price. */
function place(input: WholeHistoryInput, r: PensionMovement): Placed | null {
  const w = certificateRowPriceWindow(r.period);
  const managers = input.managersAt(r.fund, r.valor_cuota, w.fromDay, w.beforeDay);
  const what = `«${r.code} ${r.description}» of ${r.period}`;
  if (managers.length > 1) throw new NotWhole(`the price of ${what} is that of ${managers.length} managers (${managers.map((m) => m.toUpperCase()).join(", ")})`);
  const [afp] = managers;
  if (afp === undefined) {
    const lastOwn = input.displayOf(input.manager, r.fund).at(-1)?.day;
    if (lastOwn === undefined || w.beforeDay > lastOwn) return null;
    throw new NotWhole(`the price of ${what} is no manager's official one`);
  }
  let day: string | null;
  try {
    day = firstVisibleDayOfValue(input.displayOf(afp, r.fund), r.valor_cuota, w.fromDay, w.beforeDay);
  } catch (err) {
    throw new NotWhole(err instanceof Error ? err.message : String(err));
  }
  // The official value is published and the day it shows has not come.
  if (day === null && afp === input.manager) return null;
  if (day === null) throw new NotWhole(`the price of ${what} shows on no day of AFP ${afp.toUpperCase()}'s series`);
  return { ...r, afp, day };
}

function requireContribution(r: PensionMovement, contributions: readonly PensionContribution[]): void {
  const listed = contributions.filter((c) => c.fund === r.fund && c.period === r.period && c.pesos === r.pesos && Math.abs(c.cuotas - r.cuotas) < CUOTA_TOLERANCE);
  if (listed.length !== 1) throw new NotWhole(`the contribution of ${r.period} is ${listed.length === 0 ? "not on" : "twice on"} the contributions certificate`);
}
