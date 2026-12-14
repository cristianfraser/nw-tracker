/**
 * Internal rate of return of dated cash flows (XIRR), investor's view: money put in is negative,
 * money taken out (and the value held at the end) positive.
 *
 * Solved per window, with time measured in units of the window's own length, so the root is the
 * return over the window; {@link windowIrr} then annualizes it only when the window spans a
 * year or more — annualizing a day or a week turns noise into thousands of percent.
 */

export type DatedCashFlow = { ymd: string; amount: number };

function days(a: string, b: string): number {
  return (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
}

/**
 * Rate r per `periodDays` such that Σ amount × (1 + r)^(−t ÷ periodDays) = 0, t in days from
 * `baseYmd`. The net present value is scanned on a grid over (−100%, +100.000%) and the root
 * refined by regula falsi (Illinois). With withdrawals between deposits the equation can have several roots:
 * then no single rate describes the money and the result is null, as it is with no root (no
 * money in, no money out, or flows that end below zero with no rate that balances them).
 */
export function irrPerPeriod(
  flows: readonly DatedCashFlow[],
  baseYmd: string,
  periodDays: number
): number | null {
  if (!(periodDays > 0)) return null;
  // Flows of one day share their discount factor: sum them first.
  const byDay = new Map<string, number>();
  for (const f of flows) {
    if (f.amount === 0 || !Number.isFinite(f.amount)) continue;
    byDay.set(f.ymd, (byDay.get(f.ymd) ?? 0) + f.amount);
  }
  let positive = false;
  let negative = false;
  for (const a of byDay.values()) {
    if (a > 0) positive = true;
    else if (a < 0) negative = true;
  }
  if (!positive || !negative) return null;
  const baseMs = Date.parse(`${baseYmd}T00:00:00Z`);
  const ts: number[] = [];
  const as: number[] = [];
  for (const [ymd, a] of byDay) {
    if (a === 0) continue;
    ts.push((Date.parse(`${ymd}T00:00:00Z`) - baseMs) / 86_400_000 / periodDays);
    as.push(a);
  }
  const n = as.length;
  // In growth factors g = 1 + r: NPV(g) = Σ a × g^(−t).
  const npv = (g: number): number => {
    const lg = Math.log(g);
    let s = 0;
    for (let k = 0; k < n; k++) s += as[k]! * Math.exp(-ts[k]! * lg);
    return s;
  };
  const STEPS = 600;
  const logLo = Math.log(1e-6);
  const logHi = Math.log(1001);
  const h = (logHi - logLo) / STEPS;
  // The scan walks g on a log grid, so each term's factor g^(−t) is multiplied by e^(−t·h) per
  // step: one multiplication per term, not a power.
  const weight = new Float64Array(n);
  const stepFactor = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    weight[k] = Math.exp(-ts[k]! * logLo);
    stepFactor[k] = Math.exp(-ts[k]! * h);
  }
  /** NPV at the grid point the weights stand at, then the weights moved to the next one. */
  const scanStep = (): number => {
    let s = 0;
    for (let k = 0; k < n; k++) {
      const w = weight[k]!;
      s += as[k]! * w;
      weight[k] = w * stepFactor[k]!;
    }
    return s;
  };
  let bracket: [number, number, number, number] | null = null;
  let prevG = Math.exp(logLo);
  let prevV = scanStep();
  for (let i = 1; i <= STEPS; i++) {
    const g = Math.exp(logLo + h * i);
    const v = scanStep();
    if (!Number.isFinite(v) || !Number.isFinite(prevV)) return null;
    if (v === 0) return g - 1;
    if (Math.sign(v) !== Math.sign(prevV)) {
      if (bracket != null) return null;
      bracket = [prevG, g, prevV, v];
    }
    prevG = g;
    prevV = v;
  }
  if (bracket == null) return null;
  // Refined by regula falsi with the Illinois rule (an end kept twice has its value halved), which
  // reaches the same root as bisection in a fraction of the evaluations.
  let [lo, hi, fLo, fHi] = bracket;
  fLo = npv(lo);
  fHi = npv(hi);
  let side = 0;
  for (let i = 0; i < 200 && hi - lo > 1e-13; i++) {
    let x = (lo * fHi - hi * fLo) / (fHi - fLo);
    if (!(x > lo && x < hi)) x = (lo + hi) / 2;
    const fx = npv(x);
    if (fx === 0) return x - 1;
    if (Math.sign(fx) === Math.sign(fLo)) {
      lo = x;
      fLo = fx;
      if (side === -1) fHi /= 2;
      side = -1;
    } else {
      hi = x;
      fHi = fx;
      if (side === 1) fLo /= 2;
      side = 1;
    }
    if (hi - lo <= Math.abs(x) * 1e-15) break;
  }
  return (lo + hi) / 2 - 1;
}

export type WindowIrr = {
  /** The IRR as shown: annualized when `annualized`, else the return over the window. */
  pct: number;
  annualized: boolean;
};

/**
 * IRR of a window that starts holding `vStart` on `startYmd`, receives `flows` (deposits +,
 * withdrawals −, dated in (start, end]) and ends holding `vEnd` on `endYmd`. A window that
 * starts empty runs from its first flow. Annualized when it spans 365 days or more.
 */
export function windowIrr(
  vStart: number,
  startYmd: string,
  endYmd: string,
  flows: readonly DatedCashFlow[],
  vEnd: number
): WindowIrr | null {
  const inWindow = flows.filter((f) => f.ymd > startYmd && f.ymd <= endYmd && f.amount !== 0);
  let baseYmd = startYmd;
  if (vStart === 0 && inWindow.length > 0) {
    baseYmd = inWindow.reduce((min, f) => (f.ymd < min ? f.ymd : min), inWindow[0]!.ymd);
  }
  const span = days(baseYmd, endYmd);
  if (!(span > 0)) return null;
  const cash: DatedCashFlow[] = [
    { ymd: baseYmd, amount: -vStart },
    ...inWindow.map((f) => ({ ymd: f.ymd, amount: -f.amount })),
    { ymd: endYmd, amount: vEnd },
  ];
  const perWindow = irrPerPeriod(cash, baseYmd, span);
  if (perWindow == null) return null;
  if (span < 365) return { pct: perWindow, annualized: false };
  return { pct: Math.pow(1 + perWindow, 365 / span) - 1, annualized: true };
}
