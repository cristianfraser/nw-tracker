import { describe, expect, it } from "vitest";
import { roundReajustePct } from "./legalParameters.js";
import {
  ipcReajuste,
  monthBeforeYmd,
  officialIpcVariationPctBetween,
  parseSiiUtmIpcPage,
  ufWindowForIpcMonth,
  verifyOfficialIpcAgainstUf,
  type OfficialIpcLookup,
} from "./siiOfficialIpc.js";

// The SII's table shape (utm<year>.htm), 2026 values: January–August published, the rest pending.
const MONTH_ROWS = [
  ["Enero", "69.751", "837.012", "110,42", "0,4", "0,4", "2,9"],
  ["Febrero", "70.100", "841.200", "110,86", "0,4", "0,8", "3,4"],
  ["Marzo", "70.500", "846.000", "111,30", "0,4", "1,2", "3,3"],
  ["Abril", "70.900", "850.800", "112,74", "1,3", "2,5", "4,5"],
  ["Mayo", "71.200", "854.400", "112,93", "0,2", "2,7", "4,4"],
  ["Junio", "71.300", "855.600", "112,95", "0,0", "2,7", "4,8"],
  ["Julio", "71.500", "858.000", "113,05", "0,1", "2,8", "4,1"],
  ["Agosto", "71.649", "859.788", "113,15", "0,6", "3,4", "4,1"],
  ["Septiembre", "71.721", "860.652", "", "", "", ""],
  ["Octubre", "72.151", "865.812", "", "", "", ""],
  ["Noviembre", "", "", "", "", "", ""],
  ["Diciembre", "", "", "", "", "", ""],
];
const page = (rows: string[][]) =>
  `<table><tr><th>2026</th><th>UTM (1)</th></tr>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("")}</table>`;

describe("parseSiiUtmIpcPage", () => {
  it("reads the published months and stops at the first pending one", () => {
    const months = parseSiiUtmIpcPage(2026, page(MONTH_ROWS));
    expect(months).toHaveLength(8);
    expect(months[3]).toEqual({ month: "2026-04-01", variationPct: 1.3, indexPoints: 112.74 });
    expect(months[5]!.variationPct).toBe(0);
  });

  it("throws on a gap, a missing month, or a half-filled row", () => {
    const gap = MONTH_ROWS.map((r) => (r[0] === "Octubre" ? ["Octubre", "1", "1", "114,00", "0,5", "", ""] : r));
    expect(() => parseSiiUtmIpcPage(2026, page(gap))).toThrow(/after an unpublished month/);
    expect(() => parseSiiUtmIpcPage(2026, page(MONTH_ROWS.slice(1)))).toThrow(/no row for Enero/);
    const half = MONTH_ROWS.map((r) => (r[0] === "Enero" ? ["Enero", "1", "1", "110,42", "", "", ""] : r));
    expect(() => parseSiiUtmIpcPage(2026, page(half))).toThrow(/variation «»/);
  });
});

describe("verifyOfficialIpcAgainstUf", () => {
  // UF 9 Sep → 9 Oct 2026 grows by August's 0,6%.
  const uf = new Map([
    ["2026-09-09", 40000],
    ["2026-10-09", 40240],
  ]);
  const ufOn = (d: string) => uf.get(d) ?? null;

  it("maps a month to its UF window", () => {
    expect(ufWindowForIpcMonth("2026-08-01")).toEqual({ from: "2026-09-09", to: "2026-10-09" });
    expect(ufWindowForIpcMonth("2026-12-01")).toEqual({ from: "2027-01-09", to: "2027-02-09" });
  });

  it("accepts a match and leaves the latest months without UF unchecked", () => {
    const months = [
      { month: "2026-07-01", variationPct: 0.1, indexPoints: 113.05 },
      { month: "2026-08-01", variationPct: 0.6, indexPoints: 113.15 },
    ];
    // July's window (Aug 9 → Sep 9) has no UF here: it is one of the two latest, so unchecked.
    expect(verifyOfficialIpcAgainstUf(months, ufOn)).toEqual(["2026-07-01"]);
  });

  it("throws when the UF moved by another figure, or an old month cannot be checked", () => {
    expect(() => verifyOfficialIpcAgainstUf([{ month: "2026-08-01", variationPct: 0.5, indexPoints: 1 }], ufOn)).toThrow(
      /UF grew 0.6%/
    );
    const old = ["2026-01-01", "2026-02-01", "2026-08-01"].map((month) => ({ month, variationPct: 0.6, indexPoints: 1 }));
    expect(() => verifyOfficialIpcAgainstUf(old, ufOn)).toThrow(/no UF to check 2026-01-01/);
  });
});

describe("officialIpcVariationPctBetween", () => {
  // Printed index points: base-2018 values up to 2023-12, then the base-2023 restart.
  const rows = new Map([
    ["2023-11-01", { variationPct: 0.7, indexPoints: 134.8, splicedRatio: null }],
    ["2023-12-01", { variationPct: -0.5, indexPoints: 134.1, splicedRatio: null }],
    ["2024-01-01", { variationPct: 0.7, indexPoints: 101.72, splicedRatio: null }],
    ["2024-02-01", { variationPct: 0.6, indexPoints: 102.33, splicedRatio: null }],
  ]);
  const lookup = (m: string) => rows.get(m) ?? null;

  it("uses the printed index ratio inside a base", () => {
    expect(officialIpcVariationPctBetween("2023-11-01", "2023-12-01", lookup)).toBeCloseTo((134.1 / 134.8 - 1) * 100, 10);
  });

  it("bridges a base change with its published link, with no spliced index stored", () => {
    const expected = ((134.1 / 134.8) * (101.7178701 / 101.0423593) * (102.33 / 101.72) - 1) * 100;
    expect(officialIpcVariationPctBetween("2023-11-01", "2024-02-01", lookup)).toBeCloseTo(expected, 10);
    expect(officialIpcVariationPctBetween("2024-01-01", "2024-01-01", lookup)).toBe(0);
  });

  it("holds the stored spliced index to the link, naming the month", () => {
    const stating = (splicedRatio: number) => (m: string) => {
      const row = rows.get(m);
      return row ? { ...row, splicedRatio: m === "2024-01-01" ? splicedRatio : null } : null;
    };
    const pct = (l: OfficialIpcLookup) => officialIpcVariationPctBetween("2023-12-01", "2024-01-01", l);
    expect(pct(stating(101.7178701 / 101.0423593))).toBe(pct(lookup));
    expect(() => pct(stating(1.007))).toThrow(/2024-01-01 grew ×1\.007 in the stored spliced index/);
    // 2014's link has two decimals: a finer figure within their rounding agrees, the 0,2% printed for the month too.
    const y2014 = (splicedRatio: number): OfficialIpcLookup => (m) => ({ variationPct: 0.2, indexPoints: m === "2014-01-01" ? 101.69 : 111.88, splicedRatio });
    expect(() => officialIpcVariationPctBetween("2013-12-01", "2014-01-01", y2014(1.0018))).not.toThrow();
    expect(() => officialIpcVariationPctBetween("2013-12-01", "2014-01-01", y2014(1.0025))).toThrow(/2014-01-01/);
  });

  it("refuses a restart whose link is not listed", () => {
    const restart: OfficialIpcLookup = (m) => ({ variationPct: 0.3, indexPoints: m === "2029-01-01" ? 100.4 : 130, splicedRatio: 1.003 });
    expect(() => officialIpcVariationPctBetween("2028-12-01", "2029-01-01", restart)).toThrow(/2029-01-01.*IPC_BASE_CHANGES/);
  });

  it("throws on a missing month", () => {
    expect(() => officialIpcVariationPctBetween("2024-01-01", "2024-03-01", lookup)).toThrow(/2024-03-01/);
  });
});

/**
 * The SII's own year-end factors («Factores de actualización», sii.cl/valores_y_fechas/renta/<AT>/
 * personas_naturales.html, AT2015, AT2020 and AT2025) for the years whose January restarts the index,
 * from the SII's printed points alone: no spliced index is stored.
 */
describe("the SII's year-end factors of a year whose index restarts", () => {
  const YEARS = [
    {
      year: 2014,
      november: 111.22,
      december: 111.88,
      points: [101.69, 102.18, 103.04, 103.68, 104.03, 104.08, 104.32, 104.66, 105.54, 106.64, 106.66],
      factors: [1.051, 1.049, 1.044, 1.035, 1.029, 1.025, 1.025, 1.022, 1.019, 1.011, 1, 1],
      // A loss of earlier years: November to November.
      carried: 1.057,
    },
    {
      year: 2019,
      november: 119.57,
      december: 119.45,
      points: [100.75, 100.79, 101.27, 101.54, 102.15, 102.2, 102.43, 102.62, 102.63, 103.47, 103.55],
      factors: [1.029, 1.028, 1.027, 1.023, 1.02, 1.014, 1.013, 1.011, 1.009, 1.009, 1.001, 1],
      carried: 1.028,
    },
    {
      year: 2024,
      november: 134.82,
      december: 134.1,
      points: [101.72, 102.32, 102.7, 103.24, 103.52, 103.42, 104.19, 104.45, 104.54, 105.56, 105.83],
      factors: [1.047, 1.04, 1.034, 1.03, 1.025, 1.022, 1.023, 1.016, 1.013, 1.012, 1.003, 1],
      carried: 1.042,
    },
  ];

  it.each(YEARS)("$year, month by month", ({ year, november, december, points, factors, carried }) => {
    const first = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}-01`;
    const index = new Map([[first(year - 1, 11), november], [first(year - 1, 12), december], ...points.map((p, i) => [first(year, i + 1), p] as const)]);
    const lookup: OfficialIpcLookup = (m) => {
      const indexPoints = index.get(m);
      const before = index.get(monthBeforeYmd(m));
      if (indexPoints == null) return null;
      // The variation only tells a restart from an ordinary month.
      const variationPct = m === first(year, 1) || before == null ? 0 : roundReajustePct((indexPoints / before - 1) * 100);
      return { indexPoints, variationPct, splicedRatio: null };
    };
    const ipc = ipcReajuste({ round: true, floorAtZero: true, lookup, latestMonth: first(year, 11) });
    const factor = (from: string) => Math.round((1 + ipc.pct(from, first(year, 11)) / 100) * 1000) / 1000;
    expect(Array.from({ length: 12 }, (_, i) => factor(i === 0 ? first(year - 1, 12) : first(year, i)))).toEqual(factors);
    expect(factor(first(year - 1, 11))).toBe(carried);
  });
});
