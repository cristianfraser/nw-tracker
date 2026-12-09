/**
 * Turn a real bank capture into a synthetic replay fixture (docs/verification-layers-plan.md W5.1):
 * same shape, invented values, small enough to review by hand before it is committed.
 *
 *   npm run scrub:capture -w nw-tracker-ingest -- --kind=<kind> --in=<file or dir> --out=<fixture> [--seed=N]
 *
 * Kinds and what `--in` names:
 *   santander.card_feed       a `card-movements-<stamp>.json`, or a folder (its newest by name)
 *   lider.card_feed           a `lider-card-movements-<stamp>.json`, or a folder (its newest by name)
 *   santander.statement_json  a `…-estadoCuentaNacional.json` (its international twin beside it is
 *                             read too), or a folder (the national file with the newest close)
 *   santander.usd_checking    a `<stamp>-usd` capture folder, or a folder of them (the newest)
 *
 * Nothing of the capture is printed: an abort names the key path, a leak the output path. Real
 * captures live under `cfraser/`, which this command only reads.
 */
import fs from "node:fs";
import path from "node:path";
import { isScrubKind, scrubCapture, SCRUB_KINDS, type ScrubKind } from "./scrubCapture.js";
import { isRecord, parseJsonQuietly, seededRng } from "./scrubEngine.js";

function arg(name: string): string | null {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(name.length + 3);
}

function requireArg(name: string): string {
  const value = arg(name);
  if (value === null || !value.trim()) throw new Error(`--${name}= is required`);
  return value;
}

function readJson(file: string): unknown {
  return parseJsonQuietly(fs.readFileSync(file, "utf8"), "input file");
}

/** A national statement's close (`FechaFactActual`), read only to choose the newest file. */
function nationalClose(file: string): string {
  const body = readJson(file);
  const data = isRecord(body) && isRecord(body.DATA) ? body.DATA : null;
  const envelope = data ? Object.values(data)[0] : null;
  const output = isRecord(envelope) && isRecord(envelope.OUTPUT) ? envelope.OUTPUT : null;
  const header = output && isRecord(output.RESPUESTA) ? output.RESPUESTA : null;
  const close = header?.FechaFactActual;
  if (typeof close !== "string") throw new Error("a national statement file has no FechaFactActual");
  return close;
}

/** The newest file in `dir` matching `pattern`, by name (the names carry the fetch stamp). */
function newestByName(dir: string, pattern: RegExp, what: string): string {
  const names = fs.readdirSync(dir).filter((n) => pattern.test(n)).sort();
  const newest = names[names.length - 1];
  if (newest === undefined) throw new Error(`no ${what} in the --in folder`);
  return path.join(dir, newest);
}

const isDir = (p: string) => fs.statSync(p).isDirectory();

function readSource(kind: ScrubKind, input: string): unknown {
  switch (kind) {
    case "santander.card_feed":
      return readJson(isDir(input) ? newestByName(input, /^card-movements-.*\.json$/, "card feed file") : input);
    case "lider.card_feed":
      return readJson(isDir(input) ? newestByName(input, /^lider-card-movements-.*\.json$/, "Lider feed file") : input);
    case "santander.statement_json": {
      let national = input;
      if (isDir(input)) {
        const names = fs.readdirSync(input).filter((n) => /-extracto-\d+-estadoCuentaNacional\.json$/.test(n));
        const closes = new Map(names.map((n) => [n, nationalClose(path.join(input, n))]));
        const best = names.sort((a, b) => (closes.get(a) ?? "").localeCompare(closes.get(b) ?? ""))[names.length - 1];
        if (best === undefined) throw new Error("no national statement file in the --in folder");
        national = path.join(input, best);
      }
      if (!/estadoCuentaNacional\.json$/.test(national)) throw new Error("--in must name a national statement file (…estadoCuentaNacional.json)");
      const twin = national.replace(/estadoCuentaNacional\.json$/, "estadoCuentaInternacional.json");
      return { national: readJson(national), international: fs.existsSync(twin) ? readJson(twin) : null };
    }
    case "santander.usd_checking": {
      const dir = fs.existsSync(path.join(input, "request.json")) ? input : newestByName(input, /-usd$/, "dollar capture folder");
      const meta = path.join(dir, "meta.json");
      return {
        request: readJson(path.join(dir, "request.json")),
        response: readJson(path.join(dir, "response.json")),
        ...(fs.existsSync(meta) ? { meta: readJson(meta) } : {}),
      };
    }
  }
}

function main(): void {
  const kind = requireArg("kind");
  if (!isScrubKind(kind)) throw new Error(`--kind must be one of ${SCRUB_KINDS.join(", ")}`);
  const input = requireArg("in");
  const out = requireArg("out");
  const seedArg = arg("seed");
  const seed = seedArg === null ? 1 : Number(seedArg);
  if (!Number.isSafeInteger(seed)) throw new Error("--seed= must be an integer");
  const fixture = scrubCapture(kind, readSource(kind, input), seededRng(seed));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const text = `${JSON.stringify(fixture, null, 2)}\n`;
  fs.writeFileSync(out, text);
  console.log(`scrub:capture ${kind} (seed ${seed}) → ${out} (${text.length} bytes)`);
}

main();
