import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_PALETTE_RGB, paletteShadeRgb } from "nw-tracker-contracts/defaultPalette";
import { seedAssetGroups } from "./assetGroupSeed.js";
import { applyDefaultColorsToUncolouredInstall, assignDefaultAccountColor, prettyRgbTripletForAccountId } from "./defaultColors.js";

type Colored = { slug: string; color_rgb: string | null };
type FreshInstall = { groups: Colored[]; liabilityGroups: Colored[]; accounts: { assetGroupSlug: string; color_rgb: string | null }[] };

const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-default-colors-"));
afterAll(() => fs.rmSync(scratchDir, { recursive: true, force: true }));

/** A new database built and seeded by the server's own boot path, in a process of its own. */
function freshInstall(name: string): FreshInstall {
  // Without VITEST: the child is the server's own boot on a file of its own, not a test fork.
  const { VITEST: _vitest, ...parent } = process.env;
  const env = { ...parent, NW_TRACKER_TEST_DB: path.join(scratchDir, `${name}.db`) };
  const out = execFileSync(process.execPath, ["--import", "tsx", "scripts/print-fresh-install-colors.ts"], { cwd: serverDir, env, encoding: "utf8" });
  const line = out.split("\n").find((l) => l.includes("COLORS "));
  if (!line) throw new Error(`no COLORS line in:\n${out}`);
  return JSON.parse(line.slice(line.indexOf("COLORS ") + "COLORS ".length)) as FreshInstall; // json-ok: the test's own script output
}

const palette = (slug: string): string => {
  const rgb = DEFAULT_PALETTE_RGB[slug];
  if (rgb === undefined) throw new Error(`no palette entry ${slug}`);
  return rgb;
};
const shadesOf = (slug: string): string[] => Array.from({ length: 24 }, (_, n) => paletteShadeRgb(palette(slug), n));

describe("a new install's colours", () => {
  const first = freshInstall("first");
  const colorOf = (slug: string) => first.groups.find((g) => g.slug === slug)?.color_rgb;

  it("stores the palette's colour on each bucket", () => {
    for (const slug of ["net_worth", "cash_eqs", "liabilities", "liabilities_credit_card", "liabilities_mortgage", "real_estate", "inversiones", "brokerage", "brokerage_crypto", "retirement"]) {
      expect(colorOf(slug), slug).toBe(palette(slug));
    }
    expect(first.liabilityGroups).toEqual([
      { slug: "liabilities_credit_card", color_rgb: palette("liabilities_credit_card") },
      { slug: "liabilities_mortgage", color_rgb: palette("liabilities_mortgage") },
    ]);
  });

  it("gives a bucket's sub-groups shades of its colour, each its own, and a page none", () => {
    for (const [parent, children] of [
      ["cash_eqs", ["cash_savings", "checking_accounts"]],
      ["brokerage", ["brokerage_mutual_funds", "brokerage_long_term", "brokerage_acciones", "brokerage_opciones"]],
      ["retirement", ["retirement_afp_afc", "retirement_apv", "retirement_apv_a", "retirement_apv_b"]],
    ] as const) {
      const colors = children.map(colorOf);
      for (const c of colors) expect(shadesOf(parent).slice(1)).toContain(c);
      expect(new Set(colors).size).toBe(children.length);
    }
    for (const slug of ["dashboard", "flows", "flows_income", "calendar", "rates"]) expect(colorOf(slug), slug).toBeNull();
    const money = first.groups.filter((g) => g.color_rgb != null).map((g) => g.color_rgb);
    // Only a reference line repeats the colour of the group it draws.
    expect(money.length - new Set(money).size).toBe(1);
  });

  it("gives accounts shades of their bucket's colour in creation order: its own colour first, none repeated", () => {
    const of = (prefix: string) => first.accounts.filter((a) => a.assetGroupSlug.startsWith(prefix)).map((a) => a.color_rgb);
    expect(of("cash_eqs")).toEqual(shadesOf("cash_eqs").slice(0, 3));
    expect(of("retirement")).toEqual(shadesOf("retirement").slice(0, 2));
    expect(of("credit_cards")).toEqual(shadesOf("credit_cards").slice(0, 2));
    expect(of("liabilities__mortgage")).toEqual([palette("liabilities_mortgage")]);
  });

  // Boots a server of its own: past 5 s on a loaded machine.
  it("is the same on a second build", { timeout: 60_000 }, () => {
    expect(freshInstall("second")).toEqual(first);
  });
});

/** The four tables the colours live in, with the seeded asset groups and a tree built before the palette. */
function installBuiltBeforeThePalette(): DatabaseType {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE asset_groups (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, color_rgb TEXT, parent_id INTEGER);
    CREATE TABLE portfolio_groups (id INTEGER PRIMARY KEY, parent_id INTEGER, slug TEXT NOT NULL UNIQUE, color_rgb TEXT);
    CREATE TABLE liability_groups (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, color_rgb TEXT);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, asset_group_id INTEGER NOT NULL, color_rgb TEXT);
  `);
  seedAssetGroups(dbi);
  const group = dbi.prepare(`INSERT INTO portfolio_groups (slug, parent_id, color_rgb) VALUES (?, (SELECT id FROM portfolio_groups WHERE slug = ?), ?)`);
  for (const [slug, parent, color] of [
    ["dashboard", null, null],
    ["net_worth", null, null],
    ["cash_eqs", null, null],
    ["cash_savings", "cash_eqs", null],
    ["checking_accounts", "cash_eqs", null],
    ["liabilities", null, null],
    ["brokerage", null, null],
    ["brokerage_crypto", "brokerage", "234,179,8"],
  ] as const) {
    group.run(slug, parent, color);
  }
  dbi.prepare(`INSERT INTO liability_groups (slug) VALUES ('liabilities_credit_card'), ('liabilities_mortgage')`).run();
  const account = dbi.prepare(`INSERT INTO accounts (id, asset_group_id, color_rgb) VALUES (?, (SELECT id FROM asset_groups WHERE slug = ?), ?)`);
  account.run(1, "cash_eqs__cuenta_corriente", prettyRgbTripletForAccountId(1));
  account.run(2, "cash_eqs__dap", null);
  account.run(3, "cash_eqs__cuenta_vista", "1,2,3");
  account.run(4, "credit_cards__credit_card", prettyRgbTripletForAccountId(4));
  return dbi;
}

const dump = (dbi: DatabaseType) =>
  ["portfolio_groups", "liability_groups", "accounts"].map((t) => dbi.prepare(`SELECT id, color_rgb FROM ${t} ORDER BY id`).all());

describe("migration 479 on a database built before the palette", () => {
  it("gives an install nobody coloured the defaults, and keeps what was chosen there", () => {
    const dbi = installBuiltBeforeThePalette();
    applyDefaultColorsToUncolouredInstall(dbi);
    const group = (slug: string) => (dbi.prepare(`SELECT color_rgb FROM portfolio_groups WHERE slug = ?`).get(slug) as { color_rgb: string | null }).color_rgb;
    expect(group("net_worth")).toBe(palette("net_worth"));
    expect(group("cash_eqs")).toBe(palette("cash_eqs"));
    expect(group("liabilities")).toBe(palette("liabilities"));
    expect(group("brokerage")).toBe(palette("brokerage"));
    expect(group("cash_savings")).toBe(paletteShadeRgb(palette("cash_eqs"), 1));
    expect(group("checking_accounts")).toBe(paletteShadeRgb(palette("cash_eqs"), 2));
    expect(group("dashboard")).toBeNull();
    expect(dbi.prepare(`SELECT color_rgb FROM liability_groups ORDER BY id`).pluck().all()).toEqual([palette("liabilities_credit_card"), palette("liabilities_mortgage")]);
    // Accounts 1, 2 and 4 were on their generated colour or on none; account 3's was picked.
    expect(dbi.prepare(`SELECT color_rgb FROM accounts ORDER BY id`).pluck().all()).toEqual([
      palette("cash_eqs"),
      paletteShadeRgb(palette("cash_eqs"), 1),
      "1,2,3",
      palette("credit_cards"),
    ]);
    const after = dump(dbi);
    applyDefaultColorsToUncolouredInstall(dbi);
    expect(dump(dbi)).toEqual(after);
  });

  const storedColor = (dbi: DatabaseType, table: string, slug: string, rgb: string | null) =>
    dbi.prepare(`UPDATE ${table} SET color_rgb = ? WHERE slug = ?`).run(rgb, slug);
  const newAccount = (dbi: DatabaseType, assetGroupSlug: string) => {
    const id = Number(dbi.prepare(`INSERT INTO accounts (asset_group_id) SELECT id FROM asset_groups WHERE slug = ?`).run(assetGroupSlug).lastInsertRowid);
    return assignDefaultAccountColor(dbi, id);
  };

  it("shades a new account from its bucket group's stored colour, the palette's when it has none", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`DELETE FROM accounts`).run();
    dbi.prepare(`INSERT INTO portfolio_groups (slug) VALUES ('retirement')`).run();
    storedColor(dbi, "portfolio_groups", "retirement", "200,0,120");
    expect([newAccount(dbi, "retirement_afp_afc__afp"), newAccount(dbi, "retirement_afp_afc__afc")]).toEqual([
      "200,0,120",
      paletteShadeRgb("200,0,120", 1),
    ]);
    // The cards take the Pasivos group's colour, not a portfolio group's.
    storedColor(dbi, "liability_groups", "liabilities_credit_card", "10,120,90");
    expect(newAccount(dbi, "credit_cards__credit_card")).toBe("10,120,90");
    // NULL: the group follows its largest member, so the palette names the hue.
    expect(newAccount(dbi, "cash_eqs__dap")).toBe(palette("cash_eqs"));
    expect(dbi.prepare(`SELECT color_rgb FROM portfolio_groups WHERE slug = 'cash_eqs'`).pluck().get()).toBeNull();
  });

  it("gives siblings shades of any colour a person picks, the same on every build", () => {
    for (const base of ["255,255,255", "128,128,128", "0,0,0", "0,0,91", "128,128,255", "255,240,200"]) {
      const build = () => {
        const dbi = installBuiltBeforeThePalette();
        dbi.prepare(`DELETE FROM accounts`).run();
        storedColor(dbi, "portfolio_groups", "cash_eqs", base);
        return Array.from({ length: 12 }, () => newAccount(dbi, "cash_eqs__dap"));
      };
      const colors = build();
      const rgb = colors.map((c) => c.split(",").map(Number));
      for (let i = 0; i < rgb.length; i++) {
        for (let j = i + 1; j < rgb.length; j++) {
          const apart = Math.hypot(...(rgb[i] ?? []).map((v, k) => v - (rgb[j]?.[k] ?? 0)));
          expect(apart, `${base} ${colors[i]} ${colors[j]}`).toBeGreaterThan(12);
        }
      }
      expect(build(), base).toEqual(colors);
    }
  });

  it("never refuses an account a colour, however crowded its bucket", () => {
    const dbi = installBuiltBeforeThePalette();
    storedColor(dbi, "portfolio_groups", "cash_eqs", "128,128,128");
    for (let i = 0; i < 130; i++) expect(newAccount(dbi, "cash_eqs__dap")).toMatch(/^\d+,\d+,\d+$/);
  });

  it("changes nothing on a database with a coloured root", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`UPDATE portfolio_groups SET color_rgb = '160,218,232' WHERE slug = 'cash_eqs'`).run();
    const before = dump(dbi);
    applyDefaultColorsToUncolouredInstall(dbi);
    expect(dump(dbi)).toEqual(before);
  });

  it("gives a new account the first shade no other account of its bucket has, whatever those were", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`UPDATE accounts SET color_rgb = ? WHERE id = 1`).run(palette("cash_eqs"));
    const id = Number(dbi.prepare(`INSERT INTO accounts (asset_group_id) SELECT id FROM asset_groups WHERE slug = 'cash_eqs__usd'`).run().lastInsertRowid);
    expect(assignDefaultAccountColor(dbi, id)).toBe(paletteShadeRgb(palette("cash_eqs"), 1));
    const stray = Number(dbi.prepare(`INSERT INTO asset_groups (slug, label) VALUES ('vitest_no_palette', 'x')`).run().lastInsertRowid);
    const orphan = Number(dbi.prepare(`INSERT INTO accounts (asset_group_id) VALUES (?)`).run(stray).lastInsertRowid);
    expect(() => assignDefaultAccountColor(dbi, orphan)).toThrow(/no asset group of the default palette/);
  });
});
