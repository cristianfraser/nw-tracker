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
import { accountShadesOf, applyDefaultColorsToUncolouredInstall, assignDefaultAccountColor, keepingDefaultAccountColor, prettyRgbTripletForAccountId } from "./defaultColors.js";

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

  it("gives each account a shade of its bucket's colour", () => {
    const of = (prefix: string) => first.accounts.filter((a) => a.assetGroupSlug.startsWith(prefix)).map((a) => a.color_rgb);
    for (const [prefix, bucket, count] of [["cash_eqs", "cash_eqs", 3], ["retirement", "retirement", 2], ["credit_cards", "liabilities_credit_card", 2], ["liabilities__mortgage", "liabilities_mortgage", 1]] as const) {
      expect(of(prefix)).toHaveLength(count);
      for (const color of of(prefix)) expect(accountShadesOf(palette(bucket)), prefix).toContain(color);
    }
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
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, asset_group_id INTEGER NOT NULL, name TEXT NOT NULL, import_key TEXT, color_rgb TEXT, default_color_rgb TEXT);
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
  const account = dbi.prepare(`INSERT INTO accounts (id, asset_group_id, color_rgb, name, import_key) VALUES (?, (SELECT id FROM asset_groups WHERE slug = ?), ?, ?, ?)`);
  for (const [id, group, color] of [
    [1, "cash_eqs__cuenta_corriente", prettyRgbTripletForAccountId(1)],
    [2, "cash_eqs__dap", null],
    [3, "cash_eqs__cuenta_vista", "1,2,3"],
    [4, "credit_cards__credit_card", prettyRgbTripletForAccountId(4)],
  ] as const) {
    account.run(id, group, color, `Synthetic ${id}`, `import:synthetic|n=${id}`);
  }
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
    // Accounts 1, 2 and 4 were on their generated colour or on none and take a new account's; account 3's was picked.
    const colors = dbi.prepare(`SELECT color_rgb FROM accounts ORDER BY id`).pluck().all() as string[];
    expect(colors[2]).toBe("1,2,3");
    for (const [i, bucket] of [[0, "cash_eqs"], [1, "cash_eqs"], [3, "credit_cards"]] as const) {
      expect(accountShadesOf(palette(bucket))).toContain(colors[i]);
      expect(assignDefaultAccountColor(dbi, i + 1)).toBe(colors[i]);
    }
    const after = dump(dbi);
    applyDefaultColorsToUncolouredInstall(dbi);
    expect(dump(dbi)).toEqual(after);
  });

  const storedColor = (dbi: DatabaseType, table: string, slug: string, rgb: string | null) =>
    dbi.prepare(`UPDATE ${table} SET color_rgb = ? WHERE slug = ?`).run(rgb, slug);
  const newAccount = (dbi: DatabaseType, assetGroupSlug: string, key: string | null, name = "Synthetic") => {
    const id = Number(
      dbi.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) SELECT id, ?, ? FROM asset_groups WHERE slug = ?`).run(name, key, assetGroupSlug).lastInsertRowid
    );
    return assignDefaultAccountColor(dbi, id);
  };

  it("shades a new account from its bucket group's stored colour, the palette's when it has none", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`INSERT INTO portfolio_groups (slug) VALUES ('retirement')`).run();
    storedColor(dbi, "portfolio_groups", "retirement", "200,0,120");
    expect(accountShadesOf("200,0,120")).toContain(newAccount(dbi, "retirement_afp_afc__afp", "import:synthetic|a"));
    // The cards take the Pasivos group's colour, not a portfolio group's.
    storedColor(dbi, "liability_groups", "liabilities_credit_card", "10,120,90");
    expect(accountShadesOf("10,120,90")).toContain(newAccount(dbi, "credit_cards__credit_card", "import:synthetic|b"));
    // NULL: the group follows its largest member, so the palette names the hue.
    expect(accountShadesOf(palette("cash_eqs"))).toContain(newAccount(dbi, "cash_eqs__dap", "import:synthetic|c"));
    expect(dbi.prepare(`SELECT color_rgb FROM portfolio_groups WHERE slug = 'cash_eqs'`).pluck().get()).toBeNull();
  });

  it("gives an account the same colour whatever was created before it, and leaves the others' as they are", () => {
    const accounts = ["cash_eqs__dap", "cash_eqs__cuenta_vista", "credit_cards__credit_card"].flatMap((group) =>
      Array.from({ length: 12 }, (_, i) => ({ group, key: `import:synthetic|${group}|${i}` as string | null, name: `Synthetic ${i}` }))
    );
    // Typed by hand through the bare route: no key.
    accounts.push({ group: "cash_eqs__dap", key: null, name: "No key" });
    const build = (order: typeof accounts) => {
      const dbi = installBuiltBeforeThePalette();
      const before = dump(dbi);
      const colors = new Map(order.map((a) => [`${a.key} ${a.name}`, newAccount(dbi, a.group, a.key, a.name)]));
      expect(dbi.prepare(`SELECT id, color_rgb FROM accounts WHERE id <= 4 ORDER BY id`).all()).toEqual(before[2]);
      for (const [name, color] of colors) expect(dbi.prepare(`SELECT color_rgb FROM accounts WHERE COALESCE(import_key, 'null') || ' ' || name = ?`).pluck().get(name)).toBe(color);
      return Object.fromEntries(colors);
    };
    const normal = build(accounts);
    expect(build([...accounts].reverse())).toEqual(normal);
    expect(build([...accounts.slice(17), ...accounts.slice(0, 17)])).toEqual(normal);
    // Drawn over the bucket's shades, not one for all.
    expect(new Set(Object.values(normal)).size).toBeGreaterThan(accounts.length / 2);
  });

  it("takes a default colour along when a document changes the account's key or bucket, and no other colour", () => {
    const dbi = installBuiltBeforeThePalette();
    const created = newAccount(dbi, "credit_cards__credit_card", "import:synthetic|older");
    newAccount(dbi, "credit_cards__credit_card", "import:synthetic|newer");
    const colorOf = (key: string) => dbi.prepare(`SELECT color_rgb FROM accounts WHERE import_key = ?`).pluck().get(key);
    const rekey = (from: string, to: string) => {
      const id = Number(dbi.prepare(`SELECT id FROM accounts WHERE import_key = ?`).pluck().get(from));
      keepingDefaultAccountColor(dbi, id, () => dbi.prepare(`UPDATE accounts SET import_key = ? WHERE id = ?`).run(to, id));
    };
    expect(colorOf("import:synthetic|newer")).not.toBe(created);
    dbi.prepare(`DELETE FROM accounts WHERE import_key = 'import:synthetic|older'`).run();
    rekey("import:synthetic|newer", "import:synthetic|older");
    expect(colorOf("import:synthetic|older")).toBe(created);

    const inCash = newAccount(dbi, "cash_eqs__dap", "import:synthetic|moved");
    const id = Number(dbi.prepare(`SELECT id FROM accounts WHERE import_key = 'import:synthetic|moved'`).pluck().get());
    keepingDefaultAccountColor(dbi, id, () => dbi.prepare(`UPDATE accounts SET asset_group_id = (SELECT id FROM asset_groups WHERE slug = 'credit_cards__credit_card') WHERE id = ?`).run(id));
    expect(colorOf("import:synthetic|moved")).not.toBe(inCash);
    expect(accountShadesOf(palette("credit_cards"))).toContain(colorOf("import:synthetic|moved"));

    dbi.prepare(`UPDATE accounts SET color_rgb = '1,2,4' WHERE import_key = 'import:synthetic|older'`).run();
    rekey("import:synthetic|older", "import:synthetic|newer");
    expect(colorOf("import:synthetic|newer")).toBe("1,2,4");
  });

  it("leaves a colour stored before the rule as it is, also one that equals the rule's by chance", () => {
    const dbi = installBuiltBeforeThePalette();
    const byChance = newAccount(dbi, "credit_cards__credit_card", "import:synthetic|newer");
    dbi.prepare(`UPDATE accounts SET default_color_rgb = NULL WHERE import_key = 'import:synthetic|newer'`).run();
    const id = Number(dbi.prepare(`SELECT id FROM accounts WHERE import_key = 'import:synthetic|newer'`).pluck().get());
    keepingDefaultAccountColor(dbi, id, () => dbi.prepare(`UPDATE accounts SET import_key = 'import:synthetic|older' WHERE id = ?`).run(id));
    expect(dbi.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`).pluck().get(id)).toBe(byChance);
    expect(assignDefaultAccountColor(dbi, id)).not.toBe(byChance);
  });

  it("draws from shades told apart from each other, whatever colour a person picks for the bucket", () => {
    for (const base of ["255,255,255", "128,128,128", "0,0,0", "0,0,91", "128,128,255", "255,240,200", palette("brokerage")]) {
      const rgb = accountShadesOf(base).map((c) => c.split(",").map(Number));
      expect(rgb.length, base).toBeGreaterThanOrEqual(24);
      for (let i = 0; i < rgb.length; i++) {
        for (let j = i + 1; j < rgb.length; j++) {
          expect(Math.hypot(...(rgb[i] ?? []).map((v, k) => v - (rgb[j]?.[k] ?? 0))), `${base} ${i} ${j}`).toBeGreaterThan(12);
        }
      }
    }
  });

  it("changes nothing on a database with a coloured root", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`UPDATE portfolio_groups SET color_rgb = '160,218,232' WHERE slug = 'cash_eqs'`).run();
    const before = dump(dbi);
    applyDefaultColorsToUncolouredInstall(dbi);
    expect(dump(dbi)).toEqual(before);
  });

  it("throws for an account on a tree the palette does not cover", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`INSERT INTO asset_groups (slug, label) VALUES ('vitest_no_palette', 'x')`).run();
    expect(() => newAccount(dbi, "vitest_no_palette", "import:synthetic|orphan")).toThrow(/no asset group of the default palette/);
  });
});
