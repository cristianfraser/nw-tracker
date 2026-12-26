import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RawReading, storedReadings } from "../rawReadings.js";
import { balanceEnvelope, HOME_ANSWER, HOME_READING, homePortada, newestHome } from "./home.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-afc-home-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const STATED = { status: 200, body: { respuestaExitosa: true, datos: { saldo: 1_234_567, fechaUltimaCotizacion: "2031-04-01" } } };
const REFUSED = { status: 500, body: { respuestaExitosa: false, datos: null, error: { descripcion: "Error al obtener datos" } } };

function read(iso: string, answer: unknown): RawReading {
  const reading = RawReading.live(HOME_READING, new Date(iso));
  reading.store(HOME_ANSWER, {}, answer);
  return reading;
}

it.each([
  ["a balance", STATED, { balance_pesos: 1_234_567, last_contribution_month: "2031-04", unavailable_reason: null }],
  ["an error", REFUSED, { balance_pesos: null, last_contribution_month: null, unavailable_reason: "Error al obtener datos" }],
  ["no JSON", { status: 502, body: null }, { balance_pesos: null, last_contribution_month: null, unavailable_reason: "HTTP 502" }],
])("sends the same from the page's answer and from its file: %s", (_what, answer, stated) => {
  const live = read("2031-05-16T02:30:00.000Z", answer);
  const envelope = balanceEnvelope(homePortada(live), live.at);
  expect(envelope.payload).toEqual({ provider: "afc", read_at: "2031-05-16T02:30:00.000Z", ...stated });
  const [stored] = [...storedReadings(HOME_READING)];
  expect(stored && balanceEnvelope(homePortada(stored), stored.at)).toEqual(envelope);
});

it("takes the newest reading that states a balance, and one that does not only when none does", () => {
  expect(newestHome([])).toBeNull();
  read("2031-04-16T02:30:00.000Z", REFUSED);
  expect(newestHome(storedReadings(HOME_READING))?.portada.saldo).toBeNull();
  read("2031-05-16T02:30:00.000Z", STATED);
  read("2031-05-17T02:30:00.000Z", REFUSED);
  expect(newestHome(storedReadings(HOME_READING))?.at.toISOString()).toBe("2031-05-16T02:30:00.000Z");
});
