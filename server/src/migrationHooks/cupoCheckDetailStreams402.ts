import type { Database as DatabaseType } from "better-sqlite3";

/** One stream's owed as the current shape stores it (`CcOwedStream`, `ccOwedByCurrency.ts`, as of migration 402). */
type OwedStream402 = {
  currency: string;
  facturado: number;
  installment_remainder: number;
  remaining_cuotas: number;
  open_cycle_lines: number;
  total: number;
};

const STREAM_KEYS = new Set(["facturado", "installment_remainder", "remaining_cuotas", "open_cycle_lines", "total"]);

function isObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function num(o: Record<string, unknown>, key: string, where: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`migration 402: ${where} has no number «${key}»`);
  return v;
}

/** An old block (the `frame` block, or a `foreign` entry) as a stream; a `foreign` entry without plans states none. */
function streamOf(currency: string, block: unknown, where: string, plansRequired: boolean): OwedStream402 {
  if (!isObject(block)) throw new Error(`migration 402: ${where} is not an object`);
  const unknown = Object.keys(block).filter((k) => !STREAM_KEYS.has(k));
  if (unknown.length > 0) throw new Error(`migration 402: ${where} has unknown keys ${unknown.join(", ")}`);
  const hasPlans = "installment_remainder" in block || "remaining_cuotas" in block;
  if (plansRequired && !hasPlans) throw new Error(`migration 402: ${where} has no plan remainder`);
  return {
    currency,
    facturado: num(block, "facturado", where),
    installment_remainder: hasPlans ? num(block, "installment_remainder", where) : 0,
    remaining_cuotas: hasPlans ? num(block, "remaining_cuotas", where) : 0,
    open_cycle_lines: num(block, "open_cycle_lines", where),
    total: num(block, "total", where),
  };
}

/**
 * A stored verdict's `owed` in the current shape. Null stays null, one already in the current shape
 * is returned as it is (`changed` false); one with a `frame` block and a `foreign` object becomes
 * `frame_currency` + `streams` (the frame's first, the others by code); anything else throws.
 */
export function owedInStreamsShape402(owed: unknown, where: string): { owed: unknown; changed: boolean } {
  if (owed == null) return { owed, changed: false };
  if (!isObject(owed)) throw new Error(`migration 402: ${where}: owed is not an object`);
  if (typeof owed.frame_currency === "string" && Array.isArray(owed.streams) && !("frame" in owed) && !("foreign" in owed)) {
    return { owed, changed: false };
  }
  const { frame, foreign, ...rest } = owed;
  if (!isObject(frame) || typeof frame.currency !== "string" || !isObject(foreign) || "streams" in owed || "frame_currency" in owed) {
    throw new Error(`migration 402: ${where}: owed is in no known shape (keys ${Object.keys(owed).sort().join(", ")})`);
  }
  const frameCurrency = frame.currency;
  const { currency: _c, ...frameBlock } = frame;
  const others = Object.keys(foreign)
    .sort()
    .map((c) => {
      if (c === frameCurrency) throw new Error(`migration 402: ${where}: the frame ${c} is also a foreign entry`);
      return streamOf(c, foreign[c], `${where} owed.foreign.${c}`, false);
    });
  return {
    owed: { ...rest, frame_currency: frameCurrency, streams: [streamOf(frameCurrency, frameBlock, `${where} owed.frame`, true), ...others] },
    changed: true,
  };
}

/** Rewrites every stored verdict's owed into the streams shape; returns how many rows changed. Idempotent. */
export function runCupoCheckDetailStreams402(dbi: DatabaseType): number {
  const rows = dbi.prepare(`SELECT id, snapshot_id, detail FROM cc_bank_cupo_checks ORDER BY id`).all() as {
    id: number;
    snapshot_id: number;
    detail: string;
  }[];
  const update = dbi.prepare(`UPDATE cc_bank_cupo_checks SET detail = ? WHERE id = ?`);
  let changed = 0;
  for (const r of rows) {
    const detail = JSON.parse(r.detail) as unknown;
    if (!isObject(detail)) throw new Error(`migration 402: snapshot ${r.snapshot_id}'s detail is not an object`);
    const next = owedInStreamsShape402(detail.owed, `snapshot ${r.snapshot_id}`);
    if (!next.changed) continue;
    update.run(JSON.stringify({ ...detail, owed: next.owed }), r.id);
    changed += 1;
  }
  return changed;
}
