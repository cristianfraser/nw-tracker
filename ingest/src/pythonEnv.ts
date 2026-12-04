import fs from "node:fs";
import path from "node:path";
import { resolveRepoRoot } from "./paths.js";

/** The folder of the ingest service's Python scripts and of its uv project (`pyproject.toml`, `uv.lock`). */
export function pythonDir(): string {
  return path.join(resolveRepoRoot(), "ingest", "python");
}

/**
 * The interpreter of the uv environment (`ingest/python/.venv`, built from `uv.lock` by
 * `uv sync --frozen`), which holds every package the Python scripts import. A missing environment is an
 * error naming the command that builds it — the deploy does not (docs: ingest/README.md «Python»).
 */
export function ingestPython(): string {
  const python = path.join(pythonDir(), ".venv", "bin", "python");
  if (!fs.existsSync(python)) {
    throw new Error(`the Python environment is not built (${python} is missing): run \`cd ingest/python && uv sync --frozen\` (needs uv: https://docs.astral.sh/uv/)`);
  }
  return python;
}
