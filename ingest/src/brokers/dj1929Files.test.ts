import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatDj1929Csv } from "nw-tracker-contracts";
import { dj1929FilePayload, newestDj1929Files } from "./dj1929Files.js";

const csv = formatDj1929Csv([
  { operation: 13, name: "Example Index Fund", taxId: "123456789", country: "US", valueDec31Clp: 1000, gainsClp: 0, lossesClp: 0 },
  { operation: 10, name: "Example Index Fund", taxId: "123456789", country: "US", domicile: "1 Example Street Springfield 00000 USA", city: "Springfield", dividendsClp: 50, taxPaidClp: 7 },
]);

describe("DJ 1929 broker files", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "dj1929-import-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel: string, content: string | Buffer = csv) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  it("takes the newest file per broker and year", () => {
    put("fintual/2025/2025-04-03 dj1929_formato_sii_2024.csv");
    put("fintual/2026/2026-03-31 dj1929_formato_sii.csv");
    const corrected = put("fintual/2026/2026-04-10 dj1929_formato_sii.csv");
    put("fintual/2026/2026-04-01 detalle.txt", "x");
    put("racional/2026/2026-04-02 dj1929.csv");
    const found = newestDj1929Files(root);
    expect(found.map((f) => [f.broker, f.taxYear, path.basename(f.file)])).toEqual([
      ["fintual", 2025, "2025-04-03 dj1929_formato_sii_2024.csv"],
      ["fintual", 2026, path.basename(corrected)],
      ["racional", 2026, "2026-04-02 dj1929.csv"],
    ]);
  });

  it("finds nothing when nothing is staged, and refuses a stray folder or an undated file", () => {
    expect(newestDj1929Files(path.join(root, "absent"))).toEqual([]);
    put("other/2026/2026-04-02 a.csv");
    expect(() => newestDj1929Files(root)).toThrow(/not a broker folder/);
    fs.rmSync(path.join(root, "other"), { recursive: true });
    put("fintual/2026/dj1929.csv");
    expect(() => newestDj1929Files(root)).toThrow(/date prefix/);
  });

  it("builds the payload with the file's sha256, and names a file that does not parse", () => {
    const file = put("fintual/2026/2026-03-31 dj1929_formato_sii.csv");
    const payload = dj1929FilePayload({ broker: "fintual", taxYear: 2026, file });
    expect(payload.file).toEqual({ name: "2026-03-31 dj1929_formato_sii.csv", sha256: createHash("sha256").update(csv).digest("hex") });
    expect(payload.rows).toHaveLength(2);
    const bad = put("fintual/2027/2027-03-31 dj1929_formato_sii.csv", Buffer.from(csv.replace("Springfield 00000", "Sprïngfield 00000"), "latin1"));
    expect(() => dj1929FilePayload({ broker: "fintual", taxYear: 2027, file: bad })).toThrow(new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
});
