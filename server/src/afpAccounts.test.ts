import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { afpAccountImportKey } from "./accountIdentityKeys.js";
import { ensureAfpAccount, findAfpAccountId, listFollowedAfpFundAccounts } from "./afpAccounts.js";
import { AFP_UNO_CUOTA_SERIES_KEY, afpDisplaySeriesKey, parseAfpDisplaySeriesKey } from "./afpUnoSeries.js";
import { cuotaLedgerDisplayTicker, cuotaLedgerSeriesKeyForAccount } from "./cuotaLedgerAccounts.js";
import { IngestRefusal, rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const FIXTURE_PREFIX = "vitest afpAccounts";
const UNO_A = { afp: "uno", fund: "A" };
const UNO_KEY = afpAccountImportKey("uno", "A");

function afpBucketId(): number {
  const bucket = db
    .prepare(`SELECT id FROM asset_groups WHERE slug = 'afp' OR slug LIKE '%__afp' LIMIT 1`)
    .get() as { id: number } | undefined;
  if (!bucket) throw new Error("test DB has no afp asset group");
  return bucket.id;
}

function insertAfpAccount(name: string, seriesKey: string | null): number {
  return Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, notes, import_key, fund_series_key, exclude_from_group_totals)
         VALUES (?, ?, ?, ?, ?, 0)`
      )
      .run(afpBucketId(), `${FIXTURE_PREFIX} ${name}`, `test:afp-accounts|${name}`, `test:afp-accounts|${name}`, seriesKey)
      .lastInsertRowid
  );
}

afterEach(() => {
  db.prepare(`DELETE FROM accounts WHERE name LIKE ?`).run(`${FIXTURE_PREFIX}%`);
});

describe("afpDisplaySeriesKey", () => {
  it("keys a fund's display series as afp_<afp>_cuota_<fund>", () => {
    expect(afpDisplaySeriesKey("uno", "A")).toBe("afp_uno_cuota_a");
    expect(afpDisplaySeriesKey("PlanVital", "a")).toBe("afp_planvital_cuota_a");
    expect(afpDisplaySeriesKey("modelo", "E")).toBe("afp_modelo_cuota_e");
    expect(() => afpDisplaySeriesKey("plan vital", "A")).toThrow(/AFP slug/);
    expect(afpDisplaySeriesKey("santa_maria", "G1")).toBe("afp_santa_maria_cuota_g1");
    expect(() => afpDisplaySeriesKey("uno", "FONDO A")).toThrow(/fund/);
  });

  it("parses a key back and refuses other series", () => {
    expect(parseAfpDisplaySeriesKey("afp_modelo_cuota_a")).toEqual({ afp: "modelo", fund: "A" });
    expect(parseAfpDisplaySeriesKey("afp_santa_maria_cuota_g1")).toEqual({ afp: "santa_maria", fund: "G1" });
    expect(parseAfpDisplaySeriesKey("afp_uno_cuota_2060")).toEqual({ afp: "uno", fund: "2060" });
    // Longer than any fund's code: no fund's series.
    expect(parseAfpDisplaySeriesKey("afp_uno_cuota_abcdefghijklm")).toBeNull();
    expect(parseAfpDisplaySeriesKey("afp_prior_funds_a")).toBeNull();
    expect(parseAfpDisplaySeriesKey("afc_cic")).toBeNull();
  });
});

describe("cuotaLedgerSeriesKeyForAccount (afp)", () => {
  it("prices with the series the account declares; an AFP account that declares none throws", () => {
    const planvital = insertAfpAccount("planvital", "afp_planvital_cuota_a");
    const bare = insertAfpAccount("bare", null);
    expect(cuotaLedgerSeriesKeyForAccount(planvital)).toBe("afp_planvital_cuota_a");
    expect(() => cuotaLedgerSeriesKeyForAccount(bare)).toThrow(/fund_series_key/);
  });

  it("names the position ticker after the series", () => {
    expect(cuotaLedgerDisplayTicker("afp", "afp_planvital_cuota_a")).toBe("PLANVITAL-A");
    expect(cuotaLedgerDisplayTicker("afp", "afp_modelo_cuota_a")).toBe("MODELO-A");
    expect(cuotaLedgerDisplayTicker("afp", "afp_modelo_cuota_fg2060")).toBe("MODELO-FG2060");
    expect(cuotaLedgerDisplayTicker("afp", AFP_UNO_CUOTA_SERIES_KEY)).toBe("UNO-A");
    expect(cuotaLedgerDisplayTicker("afp", null)).toBe("UNO-A");
    expect(cuotaLedgerDisplayTicker("afc", "afc_cic")).toBe("AFC CIC");
    expect(() => cuotaLedgerDisplayTicker("afp", "afp_prior_funds_a")).toThrow(/afp_<afp>_cuota_<fund>/);
  });
});

describe("findAfpAccountId", () => {
  const withoutAccount = (fn: () => void) =>
    rolledBack(() => {
      db.prepare(`UPDATE accounts SET import_key = 'test:afp-accounts|parked', fund_series_key = 'afp_modelo_cuota_a' WHERE import_key = ?`).run(UNO_KEY);
      fn();
    });

  it("creates the account once, and finds it by its key", () => {
    withoutAccount(() => {
      expect(findAfpAccountId(UNO_A)).toBeNull();
      const id = ensureAfpAccount(UNO_A);
      expect([findAfpAccountId(UNO_A), ensureAfpAccount(UNO_A)]).toEqual([id, id]);
    });
  });

  it("refuses, naming it, an account made by hand on the UNO series instead of adding a second one", () => {
    withoutAccount(() => {
      const byHand = insertAfpAccount("by hand", AFP_UNO_CUOTA_SERIES_KEY);
      expect(findAfpAccountId(UNO_A)).toBeNull();
      expect(() => ensureAfpAccount(UNO_A)).toThrow(IngestRefusal);
      expect(() => ensureAfpAccount(UNO_A)).toThrow(`account ${byHand} `);
    });
  });

  it("throws when the account is priced by another series", () => {
    withoutAccount(() => {
      const id = ensureAfpAccount(UNO_A);
      db.prepare(`UPDATE accounts SET fund_series_key = 'afp_planvital_cuota_a' WHERE id = ?`).run(id);
      expect(() => findAfpAccountId(UNO_A)).toThrow(/afp_planvital_cuota_a, expected afp_uno_cuota_a/);
    });
  });
});

describe("listFollowedAfpFundAccounts", () => {
  it("follows any manager's fund while the account holds units, and one with no row yet", () => {
    rolledBack(() => {
      const [held, emptied, fresh] = ["held", "emptied", "fresh"].map((n) => insertAfpAccount(n, "afp_modelo_cuota_c")) as [number, number, number];
      const move = (id: number, cuotas: number) =>
        insertMovement({ accountId: id, amount: 1000 * cuotas, currency: "clp", occurredOn: "2030-01-02", unitsDelta: cuotas, evidence: APP_EVIDENCE });
      move(held, 5);
      move(emptied, 5);
      move(emptied, -5);
      const followed = listFollowedAfpFundAccounts().map((a) => a.accountId);
      expect([held, emptied, fresh].map((id) => followed.includes(id))).toEqual([true, false, true]);
    });
  });
});
