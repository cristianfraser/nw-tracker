/** The element at `index`, or a throw naming `what` — for reads the surrounding logic guarantees. */
export function requireAt<T>(xs: readonly T[], index: number, what: string): T {
  const x = xs[index];
  if (x === undefined) throw new Error(`${what}: no element at index ${index} (length ${xs.length})`);
  return x;
}

/** `xs[index] += amount`, throwing (naming `what`) when `index` is outside the array. */
export function addAt(xs: number[], index: number, amount: number, what: string): void {
  xs[index] = requireAt(xs, index, what) + amount;
}

/** `[year, month]` of a `YYYY-MM…` string, throwing (naming `what`) when either part is missing. */
export function yearMonthNumbers(ym: string, what: string): [number, number] {
  const parts = ym.split("-").map(Number);
  const [y, m] = parts;
  if (y === undefined || m === undefined) throw new Error(`${what}: «${ym}» is not YYYY-MM`);
  return [y, m];
}
