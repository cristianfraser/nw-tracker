/**
 * Per-file reset: the files of one fork share its process and loaded modules (`isolate: false`,
 * vitest.config.ts), so what a file changes in the process would reach the next file. This setup
 * file runs again before every file: it notes the environment and `fetch` as the file found them
 * and puts them back after it, and undoes fake timers, spies and stubbed globals and env. Any
 * other module state a file changes (a registered hook, a module-level map, a language) it puts
 * back itself in `afterAll`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, vi } from "vitest";

// No test reads the installation's own `cfraser/` (its setup switches would decide which steps a
// runner test sees run): a file that names no folder of its own gets an empty one.
process.env.CFRASER_CSV_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "nw-ingest-test-cfraser-"));

const envOnArrival = { ...process.env };
/** A file that assigns `globalThis.fetch` instead of `vi.stubGlobal` would hand its stub to the next file. */
const fetchOnArrival = globalThis.fetch;

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  globalThis.fetch = fetchOnArrival;
  for (const key of Object.keys(process.env)) if (!(key in envOnArrival)) delete process.env[key];
  for (const [key, value] of Object.entries(envOnArrival)) if (process.env[key] !== value) process.env[key] = value;
});
