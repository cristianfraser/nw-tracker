import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { afpAccountImportKey } from "./accountIdentityKeys.js";
import { ensureAfpUnoAccount, findAfpUnoAccountId, requireAfpUnoAccountId } from "./afpAccounts.js";
import { AFP_UNO_CUOTA_SERIES_KEY, afpDisplaySeriesKey, parseAfpDisplaySeriesKey } from "./afpUnoSeries.js";
import { cuotaLedgerDisplayTicker, cuotaLedgerSeriesKeyForAccount } from "./cuotaLedgerAccounts.js";
import { IngestRefusal, rolledBack } from "./ingestReceiver.js";

const FIXTURE_PREFIX = "vitest afpAccounts";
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
    expect(() => afpDisplaySeriesKey("uno", "F")).toThrow(/fund/);
    expect(() => afpDisplaySeriesKey("uno", "AB")).toThrow(/fund/);
  });

  it("parses a key back and refuses other series", () => {
    expect(parseAfpDisplaySeriesKey("afp_modelo_cuota_a")).toEqual({ afp: "modelo", fund: "A" });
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
    expect(cuotaLedgerDisplayTicker("afp", AFP_UNO_CUOTA_SERIES_KEY)).toBe("UNO-A");
    expect(cuotaLedgerDisplayTicker("afp", null)).toBe("UNO-A");
    expect(cuotaLedgerDisplayTicker("afc", "afc_cic")).toBe("AFC CIC");
    expect(() => cuotaLedgerDisplayTicker("afp", "afp_prior_funds_a")).toThrow(/afp_<afp>_cuota_<fund>/);
  });
});

describe("findAfpUnoAccountId", () => {
  const withoutAccount = (fn: () => void) =>
    rolledBack(() => {
      db.prepare(`UPDATE accounts SET import_key = 'test:afp-accounts|parked', fund_series_key = 'afp_modelo_cuota_a' WHERE import_key = ?`).run(UNO_KEY);
      fn();
    });

  it("creates the account once, and finds it by its key", () => {
    withoutAccount(() => {
      expect(findAfpUnoAccountId()).toBeNull();
      expect(() => requireAfpUnoAccountId()).toThrow(UNO_KEY);
      const id = ensureAfpUnoAccount();
      expect([findAfpUnoAccountId(), requireAfpUnoAccountId(), ensureAfpUnoAccount()]).toEqual([id, id, id]);
    });
  });

  it("refuses, naming it, an account made by hand on the UNO series instead of adding a second one", () => {
    withoutAccount(() => {
      const byHand = insertAfpAccount("by hand", AFP_UNO_CUOTA_SERIES_KEY);
      expect(findAfpUnoAccountId()).toBeNull();
      expect(() => ensureAfpUnoAccount()).toThrow(IngestRefusal);
      expect(() => ensureAfpUnoAccount()).toThrow(`account ${byHand} `);
    });
  });

  it("throws when the account is priced by another series", () => {
    withoutAccount(() => {
      const id = ensureAfpUnoAccount();
      db.prepare(`UPDATE accounts SET fund_series_key = 'afp_planvital_cuota_a' WHERE id = ?`).run(id);
      expect(() => findAfpUnoAccountId()).toThrow(/afp_planvital_cuota_a, expected afp_uno_cuota_a/);
    });
  });
});
