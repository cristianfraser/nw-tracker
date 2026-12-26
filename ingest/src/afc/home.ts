/**
 * What the AFC's home page states of the fund (its own summary call, `sva-portada/v1`), read from the
 * answer as it was kept (`rawReadings.ts`), and the envelope it is sent in. A home page that answers an
 * error states no balance, never zero.
 */
import { unemploymentFundBalanceKind } from "nw-tracker-contracts";
import type { RawReading, ReadingKind } from "../rawReadings.js";

/** Kept whole: a file is under a kilobyte, and the AFC is read on a few nights a month. */
export const HOME_READING: ReadingKind = { source: "afc", kind: "home", keep: "all" };
export const HOME_ANSWER = "sva-portada";
/** The certificate of contributions as last downloaded, always of the whole history. */
export const AFC_CERTIFICATE = "cotizaciones-latest.pdf";

export type Portada = { saldo: number | null; fechaUltimaCotizacion: string | null; error: string | null };

/** One stored answer: the summary call's HTTP status and its body (null when it was not JSON). */
export type HomeAnswer = { status: number; body: unknown };

function portadaOf({ status, body }: HomeAnswer): Portada {
  const json = body as
    | { respuestaExitosa?: boolean; datos?: { saldo?: number; fechaUltimaCotizacion?: string | null } | null; error?: { descripcion?: string } | null }
    | null;
  if (!json?.respuestaExitosa || !json.datos) return { saldo: null, fechaUltimaCotizacion: null, error: json?.error?.descripcion ?? `HTTP ${status}` };
  const { saldo, fechaUltimaCotizacion } = json.datos;
  if (typeof saldo !== "number") throw new Error("AFC: portada without a numeric saldo");
  return { saldo, fechaUltimaCotizacion: fechaUltimaCotizacion ?? null, error: null };
}

/** The last answer of a reading, or null when the page made no summary call. */
export function homePortada(reading: RawReading): Portada | null {
  const last = reading.all(HOME_ANSWER).at(-1);
  return last === undefined ? null : portadaOf(last as HomeAnswer);
}

/** The newest reading that states a balance, else the newest. */
export function newestHome(readings: Iterable<RawReading>): { portada: Portada; at: Date } | null {
  let newest: { portada: Portada; at: Date } | null = null;
  for (const reading of readings) {
    const portada = homePortada(reading);
    if (!portada) continue;
    if (portada.saldo !== null) return { portada, at: reading.at };
    newest ??= { portada, at: reading.at };
  }
  return newest;
}

/** `2026-04-01` (fechaUltimaCotizacion) → `2026-04`; anything else throws. */
function contributionMonth(raw: string | null): string | null {
  if (raw == null) return null;
  const m = /^(\d{4})-(\d{2})-\d{2}/.exec(raw);
  if (!m) throw new Error(`AFC: fechaUltimaCotizacion «${raw}» is not a date`);
  return `${m[1]}-${m[2]}`;
}

/** Where both of the AFC's envelopes come from. */
export const afcSource = (at: Date) => ({ channel: "web_session" as const, ref: "personas.afc.cl", label: "AFC sucursal virtual", fetched_at: at.toISOString() });

export const balanceEnvelope = (portada: Portada | null, at: Date) => ({
  payload: unemploymentFundBalanceKind.payload.parse({
    provider: "afc",
    read_at: at.toISOString(),
    balance_pesos: portada?.saldo ?? null,
    last_contribution_month: contributionMonth(portada?.fechaUltimaCotizacion ?? null),
    unavailable_reason: portada ? portada.error : "the home page made no summary call",
  }),
  source: afcSource(at),
});
