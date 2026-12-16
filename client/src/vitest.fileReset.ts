/**
 * Per-file reset: the files of one fork share its process and loaded modules (`isolate: false`,
 * vitest.config.ts), so what a file changes in the process would reach the next file. This setup
 * file runs again before every file: it notes the environment, `fetch` and the UI language as the
 * file found them and puts them back after it, sets the decimal separator back to the one a fresh
 * process starts with, and undoes fake timers, spies and stubbed globals and env. Any other module
 * state a file changes (a registered hook, a module-level map) it puts back itself in `afterAll`.
 */
import { afterAll, vi } from "vitest";
import { setDecimalSeparatorForFormatting } from "./format";
import i18n from "./i18n";
import { readInitialDecimalSeparator } from "./numberFormatPreference";

const envOnArrival = { ...process.env };
/** A file that assigns `globalThis.fetch` instead of `vi.stubGlobal` would hand its stub to the next file. */
const fetchOnArrival = globalThis.fetch;
const languageOnArrival = i18n.language;

afterAll(async () => {
  if (i18n.language !== languageOnArrival) await i18n.changeLanguage(languageOnArrival);
  setDecimalSeparatorForFormatting(readInitialDecimalSeparator());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  globalThis.fetch = fetchOnArrival;
  for (const key of Object.keys(process.env)) if (!(key in envOnArrival)) delete process.env[key];
  for (const [key, value] of Object.entries(envOnArrival)) if (process.env[key] !== value) process.env[key] = value;
});
