/**
 * The reshape of docs/card-statement-streams-plan.md S3a (served shape) for
 * `capture-card-payloads.ts --diff <old> <new> --reshape=scripts/parity-reshape/streams.ts`: maps a
 * payload captured before S3a onto the shape S3a serves. Pure: it reads only the payload it is given.
 *
 * - A ledger (`billing_currency` + `facturaciones`, the card payload, a group's merged ledger, the
 *   detail bundle's `ccLedger`): each facturación row's `facturado` + `facturado_foreign[]` become
 *   `streams[]` — the frame stream first (`facturado`, the row's `cuota_a_pagar` and
 *   `deuda_en_cuotas`, `billing_amount` = `facturado`, no rate), a foreign entry in the ledger's own
 *   currency (a group in a display unit a member bills a side in) added to it as its own figures, then
 *   every other entry with anything in it (a figure or a rate) as a stream with no cuotas;
 *   `by_currency` = `months` as the frame stream's (none when empty); every purchase row gains the
 *   ledger's currency.
 * - A historial bar: `facturado_foreign_total` / `facturado_foreign` → `other_streams_total` /
 *   `other_streams`.
 * - An owed per currency (`owed-by-currency.json`, a cupo verdict's `owed`): `frame` + `foreign` →
 *   `frame_currency` + `streams` (the frame's first, the others by code, a stream without plans at 0).
 * - A glance: another side that uses something gets its segments — the previous facturación's unpaid
 *   part and the open cycle's purchases (the rest of what it uses).
 *
 * Valid for captures where every cuota plan is in its card's frame and no side of another currency
 * has a next cycle or pending cuota purchases (the home and demo bases): the old shape does not carry
 * another stream's cuotas.
 */

type Json = unknown;
type Obj = Record<string, Json>;

const MINOR_DIGITS: Record<string, number> = { clp: 0, usd: 2, eur: 2 };

function isObj(v: Json): v is Obj {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function round(v: number, currency: string): number {
  const d = MINOR_DIGITS[currency];
  if (d == null) throw new Error(`reshape streams: no minor digits for ${currency}`);
  const f = 10 ** d;
  return Math.round(v * f) / f + 0;
}

function sumNullable(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

type OldForeign = { currency: string; amount: number | null; billing_amount: number | null; rate: number | null; rate_source: string | null };

function reshapeRow(row: Obj, billing: string): Obj {
  const { facturado, facturado_foreign, ...rest } = row;
  const foreign = facturado_foreign as OldForeign[];
  let fact = facturado as number | null;
  let billingAmount = facturado as number | null;
  const others: Obj[] = [];
  for (const f of foreign) {
    if (f.currency === billing) {
      fact = sumNullable(fact, f.amount);
      billingAmount = sumNullable(billingAmount, f.amount);
      continue;
    }
    if (f.amount == null && f.billing_amount == null && f.rate == null) continue;
    others.push({
      currency: f.currency,
      facturado: f.amount,
      cuota_a_pagar: null,
      deuda_en_cuotas: null,
      billing_amount: f.billing_amount,
      rate: f.rate,
      rate_source: f.rate_source,
    });
  }
  const folded = foreign.some((f) => f.currency === billing);
  return {
    ...rest,
    streams: [
      {
        currency: billing,
        facturado: folded && fact != null ? round(fact, billing) : fact,
        cuota_a_pagar: row.cuota_a_pagar ?? null,
        deuda_en_cuotas: row.deuda_en_cuotas ?? null,
        billing_amount: folded && billingAmount != null ? round(billingAmount, billing) : billingAmount,
        rate: null,
        rate_source: null,
      },
      ...others,
    ],
  };
}

function reshapeLedger(ledger: Obj): Obj {
  const billing = ledger.billing_currency as string;
  const out: Obj = { ...ledger };
  if (Array.isArray(ledger.facturaciones)) out.facturaciones = (ledger.facturaciones as Obj[]).map((r) => reshapeRow(r, billing));
  const months = (ledger.months as Json[] | undefined) ?? [];
  out.by_currency = months.length > 0 ? [{ currency: billing, months }] : [];
  for (const key of ["purchases", "purchases_completed", "hidden_cancelled_purchases"]) {
    if (Array.isArray(ledger[key])) out[key] = (ledger[key] as Obj[]).map((p) => ({ ...p, currency: billing }));
  }
  return out;
}

function reshapeOwed(owed: Obj): Obj {
  const { frame, foreign, ...rest } = owed as { frame: Obj; foreign: Record<string, Obj> } & Obj;
  const { currency, ...frameBlock } = frame;
  const stream = (c: string, b: Obj): Obj => ({
    currency: c,
    facturado: b.facturado,
    installment_remainder: b.installment_remainder ?? 0,
    remaining_cuotas: b.remaining_cuotas ?? 0,
    open_cycle_lines: b.open_cycle_lines,
    total: b.total,
  });
  return {
    ...rest,
    frame_currency: currency,
    streams: [stream(currency as string, frameBlock), ...Object.keys(foreign).sort().map((c) => stream(c, foreign[c]!))],
  };
}

function reshapeGlance(glance: Obj): Obj {
  const billing = glance.billing_currency as string;
  const previous = glance.previous as { billing_month: string; owed: { currency: string; amount: number }[] } | null;
  const open = glance.open as { billing_month: string };
  const sides = (glance.sides as Obj[]).map((side) => {
    const currency = side.currency as string;
    const used = side.used as number;
    if (currency === billing || side.segments != null || !(used > 0)) return side;
    const total = side.total as number | null;
    const scale = Math.max(total ?? 0, used);
    const share = (amount: number) => (scale > 0 ? amount / scale : 0);
    const prev = round(previous?.owed.find((o) => o.currency === currency)?.amount ?? 0, currency);
    const purchases = round(used - prev, currency);
    const segments: Obj[] = [];
    if (prev !== 0 && previous) segments.push({ kind: "previous", billing_month: previous.billing_month, amount: prev, share: share(prev) });
    if (purchases !== 0) segments.push({ kind: "purchases", billing_month: open.billing_month, amount: purchases, share: share(purchases) });
    return { ...side, segments };
  });
  return { ...glance, sides };
}

function walk(v: Json): Json {
  if (Array.isArray(v)) return v.map(walk);
  if (!isObj(v)) return v;
  let o: Obj = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  if (typeof o.billing_currency === "string" && Array.isArray(o.facturaciones) && Array.isArray(o.months)) o = reshapeLedger(o);
  if ("facturado_foreign_total" in o) {
    const { facturado_foreign_total, facturado_foreign, ...rest } = o;
    o = { ...rest, other_streams_total: facturado_foreign_total, other_streams: facturado_foreign };
  }
  if (isObj(o.frame) && isObj(o.foreign) && "last_closed_billing_month" in o) o = reshapeOwed(o);
  if (typeof o.billing_currency === "string" && Array.isArray(o.sides) && isObj(o.open)) o = reshapeGlance(o);
  return o;
}

export default function streams(_payloadPath: string, json: unknown): unknown {
  return walk(json);
}
