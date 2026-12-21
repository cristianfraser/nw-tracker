/**
 * How full a running step's bar is, in percent: 90 % once nine tenths of its usual time have gone
 * by, 95 % at the usual time, and there it waits until the step ends (its real end is unknown).
 */
export function stepProgressPercent(elapsedSeconds: number, usualSeconds: number): number {
  if (elapsedSeconds >= usualSeconds) return 95;
  const share = Math.max(0, elapsedSeconds) / usualSeconds;
  return share <= 0.9 ? share * 100 : 90 + (share - 0.9) * 50;
}
