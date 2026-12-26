import { ClassifiedStepError } from "../stepFailure.js";

/**
 * Santander's API mixes key casing between endpoints (`Cabecera`/`Entrada` on the movements call,
 * `cabecera`/`INPUT` on the statement one), so every lookup here is case-insensitive.
 */
export function pick(obj: unknown, ...keys: string[]): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  const entries = Object.entries(obj as Record<string, unknown>);
  for (const key of keys) {
    const hit = entries.find(([k]) => k.toLowerCase() === key.toLowerCase());
    if (hit) return hit[1];
  }
  return undefined;
}

export function pickString(obj: unknown, ...keys: string[]): string | null {
  const value = pick(obj, ...keys);
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/**
 * The bank gave no answer to what was asked: its gateway said so, or the view's call never came. Told
 * apart from the other timeouts by its type, not its class: a selector that is not there is a
 * `timeout` too, and says the page changed.
 */
export class NoBankAnswerError extends ClassifiedStepError {
  constructor(message: string) {
    super({ class: "transient", kind: "timeout" }, message);
    this.name = "NoBankAnswerError";
  }
}

/** The gateway's STATUS when it could not reach the bank's own service (its page says «No es posible abrir la Url»). */
const GATEWAY_UNREACHABLE_STATUS = "600";

/**
 * Throw when the gateway says it could not reach the service behind it: the bank's side, for a while.
 * Transient, so a later run reads it; nothing is retried here, since a retry could cost a sign-in.
 */
export function assertGatewayReached(responseBody: unknown, endpoint: string): void {
  if (pickString(pick(responseBody, "METADATA"), "STATUS") !== GATEWAY_UNREACHABLE_STATUS) return;
  throw new NoBankAnswerError(
    `${endpoint}: temporary failure at the bank, its gateway could not reach its own service (STATUS ${GATEWAY_UNREACHABLE_STATUS})`,
  );
}

/**
 * Success is reported at two levels and BOTH must be checked.
 *
 * `METADATA.STATUS` is the gateway's verdict; the backend's own result hides in
 * `DATA.Informacion.Codigo` (or `INFO.CODERR`). A backend timeout comes back as HTTP 200 with
 * `METADATA.STATUS: "0"` and `Informacion.Codigo: "16"` — checking only the outer status reports a
 * failed call as a successful one (observed 2026-08-04 on the statement-PDF endpoint).
 */
export function assertApiOk(responseBody: unknown, endpoint: string): void {
  const metadata = pick(responseBody, "METADATA");
  const status = pickString(metadata, "STATUS");
  if (status === null) throw new Error(`${endpoint}: response has no METADATA.STATUS`);
  assertGatewayReached(responseBody, endpoint);
  if (status !== "0") {
    // Cut short: the gateway's STATUS 101 («Error al validar token Oauth 2.0: …») quotes the whole
    // bearer token, which must not reach the run log or the diagnostics (seen 2026-10-10).
    const description = (pickString(metadata, "DESCRIPCION") ?? "(no description)").slice(0, 60);
    throw new Error(`${endpoint}: API returned STATUS ${status} — ${description}`);
  }
  const inner = innerResultCode(responseBody);
  if (inner && inner.code !== "00" && inner.code !== "0") {
    throw new Error(`${endpoint}: backend returned ${inner.code} — ${inner.message}`);
  }
}

/** The backend result buried under `DATA`, whichever envelope this endpoint uses. */
export function innerResultCode(responseBody: unknown): { code: string; message: string } | null {
  const data = pick(responseBody, "DATA");
  const informacion = pick(data, "Informacion");
  const code = pickString(informacion, "Codigo");
  if (code !== null) {
    const message = pickString(informacion, "Mensaje") ?? pickString(informacion, "Resultado") ?? "";
    return { code, message };
  }
  // `AS_TIB_*` envelopes report through INFO.CODERR instead.
  for (const value of Object.values((data as Record<string, unknown>) ?? {})) {
    const info = pick(value, "INFO");
    const coderr = pickString(info, "CODERR");
    if (coderr !== null) {
      return { code: coderr, message: pickString(info, "MSGUSUARIO") ?? pickString(info, "DESERR") ?? "" };
    }
  }
  return null;
}

/**
 * "SALDO INICIAL" is the previous period's billed total, not a movement of this period — the one
 * row that must never reach the ledger AS A LINE. The fetcher keeps it apart (`saldoInicial` on
 * each slide): dated at the latest close, it is how the server learns a facturación closed.
 */
export function isSaldoInicialRow(row: unknown): boolean {
  const description = pickString(row, "Descripcion") ?? "";
  return /^\s*saldo\s+inicial\s*$/i.test(description);
}
