import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import fc from "fast-check";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { colorDistance, DEFAULT_PALETTE_RGB } from "nw-tracker-contracts/defaultPalette";
import { seedAssetGroups } from "./assetGroupSeed.js";
import { prettyRgbTripletForAccountId } from "./colorTree.js";
import { applyDefaultColors, applyDefaultColorsToUncolouredInstall, assignDefaultAccountColor, keepingDefaultAccountColor } from "./defaultColors.js";

type Colored = { slug: string; color_rgb: string | null; default_color_rgb: string | null };
type FreshInstall = {
  groups: Colored[];
  liabilityGroups: Colored[];
  accounts: { assetGroupSlug: string; color_rgb: string | null }[];
  recoloured: number;
  afterPass: number;
};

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

describe("a new install's colours", () => {
  const first = freshInstall("first");
  const colorOf = (slug: string) => first.groups.find((g) => g.slug === slug)?.color_rgb;

  it("stores the palette's colour on each bucket, as a default", () => {
    for (const slug of ["net_worth", "cash_eqs", "liabilities", "liabilities_credit_card", "liabilities_mortgage", "real_estate", "inversiones", "brokerage", "brokerage_crypto", "retirement"]) {
      expect(colorOf(slug), slug).toBe(palette(slug));
    }
    expect(first.liabilityGroups.map((g) => [g.slug, g.color_rgb])).toEqual([
      ["liabilities_credit_card", palette("liabilities_credit_card")],
      ["liabilities_mortgage", palette("liabilities_mortgage")],
    ]);
    for (const g of [...first.groups, ...first.liabilityGroups]) expect(g.default_color_rgb, g.slug).toBe(g.color_rgb);
  });

  it("gives a page no colour, and a group that holds nothing its bucket's", () => {
    for (const slug of ["dashboard", "flows", "flows_income", "calendar", "rates"]) expect(colorOf(slug), slug).toBeNull();
    for (const slug of ["brokerage_mutual_funds", "brokerage_acciones", "brokerage_opciones"]) expect(colorOf(slug), slug).toBe(palette("brokerage"));
  });

  it("gives the two cash groups that hold accounts their own colours, and every account one", () => {
    expect(colorOf("cash_savings")).not.toBe(colorOf("checking_accounts"));
    const colors = first.accounts.map((a) => a.color_rgb);
    expect(colors).not.toContain(null);
    expect(new Set(colors).size).toBe(colors.length);
    expect(first.afterPass).toBe(0);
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
    CREATE TABLE portfolio_groups (id INTEGER PRIMARY KEY, parent_id INTEGER, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '',
      label_i18n_key TEXT, asset_group_slug TEXT, group_kind TEXT NOT NULL DEFAULT 'bucket', color_rgb TEXT, default_color_rgb TEXT);
    CREATE TABLE liability_groups (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '', label_i18n_key TEXT, color_rgb TEXT, default_color_rgb TEXT);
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
    ["retirement", null, null],
    ["retirement_afp_afc", "retirement", null],
    ["liabilities", null, null],
    ["brokerage", null, null],
    ["brokerage_acciones", "brokerage", null],
    ["brokerage_crypto", "brokerage", "234,179,8"],
  ] as const) {
    group.run(slug, parent, color);
  }
  dbi.prepare(`UPDATE portfolio_groups SET asset_group_slug = 'cash_eqs__' || slug WHERE slug IN ('cash_savings', 'checking_accounts')`).run();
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
    expect(group("brokerage_crypto")).toBe("234,179,8");
    // It holds no account yet.
    expect(group("brokerage_acciones")).toBe(palette("brokerage"));
    expect(group("dashboard")).toBeNull();
    expect(dbi.prepare(`SELECT color_rgb FROM liability_groups ORDER BY id`).pluck().all()).toEqual([palette("liabilities_credit_card"), palette("liabilities_mortgage")]);
    // Accounts 1, 2 and 4 were on their generated colour or on none; account 3's was picked.
    const colors = dbi.prepare(`SELECT color_rgb FROM accounts ORDER BY id`).pluck().all() as string[];
    expect(colors[2]).toBe("1,2,3");
    for (const i of [0, 1, 3]) expect(colors[i]).not.toBe(prettyRgbTripletForAccountId(i + 1));
    expect(new Set(colors).size).toBe(4);
    const after = dump(dbi);
    applyDefaultColorsToUncolouredInstall(dbi);
    expect(dump(dbi)).toEqual(after);
  });

  it("changes nothing on a database with a coloured root", () => {
    const dbi = installBuiltBeforeThePalette();
    dbi.prepare(`UPDATE portfolio_groups SET color_rgb = '160,218,232' WHERE slug = 'cash_eqs'`).run();
    const before = dump(dbi);
    applyDefaultColorsToUncolouredInstall(dbi);
    expect(dump(dbi)).toEqual(before);
  });
});

/** A new install: every group on its default, no account. */
function newInstall(): DatabaseType {
  const dbi = installBuiltBeforeThePalette();
  dbi.prepare(`DELETE FROM accounts`).run();
  applyDefaultColorsToUncolouredInstall(dbi);
  dbi.exec(`UPDATE portfolio_groups SET default_color_rgb = color_rgb; UPDATE liability_groups SET default_color_rgb = color_rgb;`);
  return dbi;
}
const newAccount = (dbi: DatabaseType, assetGroupSlug: string, key: string | null, name = "Synthetic") => {
  const id = Number(
    dbi.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) SELECT id, ?, ? FROM asset_groups WHERE slug = ?`).run(name, key, assetGroupSlug).lastInsertRowid
  );
  return { id, color: assignDefaultAccountColor(dbi, id) };
};
const accountColor = (dbi: DatabaseType, id: number) => dbi.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`).pluck().get(id) as string;
/** Colours by identity, without a row id. */
const colorsByIdentity = (dbi: DatabaseType) => ({
  accounts: dbi.prepare(`SELECT COALESCE(import_key, name) AS k, color_rgb, default_color_rgb FROM accounts ORDER BY k`).all(),
  groups: dbi.prepare(`SELECT slug, color_rgb, default_color_rgb FROM portfolio_groups ORDER BY slug`).all(),
});

type Synthetic = { group: string; key: string | null; name: string };
const SYNTHETIC: readonly Synthetic[] = [
  ...["cash_eqs__dap", "cash_eqs__cuenta_vista", "credit_cards__credit_card", "retirement_afp_afc__afp", "brokerage_acciones__spy"].flatMap((group) =>
    Array.from({ length: 9 }, (_, i) => ({ group, key: `import:synthetic|${group}|${i}`, name: `Synthetic ${i}` }))
  ),
  // Typed by hand through the bare route: no key.
  { group: "cash_eqs__dap", key: null, name: "No key" },
];

describe("the default colours of an install", () => {
  it("are the same whatever order its accounts arrive in, once the pass has run", () => {
    const build = (order: readonly Synthetic[], passEvery: number) => {
      const dbi = newInstall();
      order.forEach((a, i) => {
        newAccount(dbi, a.group, a.key, a.name);
        if (i % passEvery === passEvery - 1) applyDefaultColors(dbi);
      });
      applyDefaultColors(dbi);
      expect(applyDefaultColors(dbi)).toBe(0);
      return colorsByIdentity(dbi);
    };
    const normal = build(SYNTHETIC, 100);
    expect(build([...SYNTHETIC].reverse(), 7)).toEqual(normal);
    expect(build([...SYNTHETIC.slice(17), ...SYNTHETIC.slice(0, 17)], 1)).toEqual(normal);
  });

  it("are the same for any arrival order, passes in between, a key or a group learned later, and a group that follows its largest", () => {
    // Each arrives under its final key and group, or under a first one that a later document corrects.
    const accounts = SYNTHETIC.slice(0, 40).map((a, i) => ({ ...a, late: i % 7 === 0, elsewhere: i % 11 === 0 }));
    const events = accounts.flatMap((a, i) => [{ i, what: "arrive" as const }, ...(a.late || a.elsewhere ? [{ i, what: "correct" as const }] : []), ...(i % 9 === 0 ? [{ i, what: "pass" as const }] : [])]);
    const build = (order: typeof events, follows: boolean) => {
      const dbi = newInstall();
      if (follows) dbi.prepare(`UPDATE portfolio_groups SET color_rgb = NULL, default_color_rgb = NULL WHERE slug = 'checking_accounts'`).run();
      const idOf = new Map<number, number>();
      const corrected = new Set<number>();
      const at = (i: number) => {
        const a = accounts[i];
        if (!a) throw new Error(`no synthetic ${i}`);
        return a;
      };
      for (const { i, what } of order) {
        const a = at(i);
        const id = idOf.get(i);
        if (what === "pass") applyDefaultColors(dbi);
        else if (what === "arrive") {
          // The correction came first: it arrives as what it is.
          const early = !corrected.has(i);
          const { id: made } = newAccount(dbi, early && a.elsewhere ? "cash_eqs__dap" : a.group, early && a.late ? `import:synthetic|first|${i}` : a.key, a.name);
          idOf.set(i, made);
        } else {
          corrected.add(i);
          if (id !== undefined) {
            keepingDefaultAccountColor(dbi, id, () =>
              dbi.prepare(`UPDATE accounts SET import_key = ?, asset_group_id = (SELECT id FROM asset_groups WHERE slug = ?) WHERE id = ?`).run(a.key, a.group, id)
            );
          }
        }
      }
      applyDefaultColors(dbi);
      const colors = colorsByIdentity(dbi);
      dbi.close();
      return colors;
    };
    const plain = { true: build(events, true), false: build(events, false) };
    expect(plain.true).not.toEqual(plain.false);
    fc.assert(
      fc.property(fc.shuffledSubarray(events, { minLength: events.length }), fc.boolean(), (order, follows) => {
        expect(build(order, follows)).toEqual(plain[`${follows}`]);
      }),
      { numRuns: 25 }
    );
  }, 60_000);

  it("give a new account a colour of its own and move no other one until the pass", () => {
    const dbi = newInstall();
    for (const a of SYNTHETIC) newAccount(dbi, a.group, a.key, a.name);
    applyDefaultColors(dbi);
    const before = colorsByIdentity(dbi).accounts;
    const { color } = newAccount(dbi, "brokerage_acciones__spy", "import:synthetic|zz");
    const others = dbi.prepare(`SELECT color_rgb FROM accounts WHERE import_key LIKE 'import:synthetic|brokerage%'`).pluck().all() as string[];
    for (const other of others) expect(colorDistance(color, other)).toBeGreaterThan(0.03);
    expect(colorsByIdentity(dbi).accounts.filter((a) => (a as { k: string }).k !== "import:synthetic|zz")).toEqual(before);
  });

  it("never touch a picked colour, nor one from before defaults were kept", () => {
    const dbi = newInstall();
    const ids = SYNTHETIC.map((a) => newAccount(dbi, a.group, a.key, a.name).id);
    const [older, pickedOne] = [ids[0] ?? 0, ids[1] ?? 0];
    dbi.prepare(`UPDATE accounts SET default_color_rgb = NULL WHERE id = ?`).run(older);
    dbi.prepare(`UPDATE accounts SET color_rgb = '1,2,3', default_color_rgb = NULL WHERE id = ?`).run(pickedOne);
    dbi.prepare(`UPDATE portfolio_groups SET color_rgb = '200,0,120', default_color_rgb = NULL WHERE slug = 'cash_eqs'`).run();
    dbi.prepare(`UPDATE portfolio_groups SET color_rgb = NULL, default_color_rgb = NULL WHERE slug = 'checking_accounts'`).run();
    const kept = accountColor(dbi, older);
    applyDefaultColors(dbi);
    expect(accountColor(dbi, older)).toBe(kept);
    expect(accountColor(dbi, pickedOne)).toBe("1,2,3");
    const group = dbi.prepare(`SELECT color_rgb FROM portfolio_groups WHERE slug = ?`).pluck();
    expect(group.get("cash_eqs")).toBe("200,0,120");
    // «Follow my largest member» stays a choice.
    expect(group.get("checking_accounts")).toBeNull();
  });

  it("change nothing on an install from before the marks but a new account's own", () => {
    const dbi = newInstall();
    for (const a of SYNTHETIC) newAccount(dbi, a.group, a.key, a.name);
    dbi.exec(`UPDATE accounts SET default_color_rgb = NULL; UPDATE portfolio_groups SET default_color_rgb = NULL; UPDATE liability_groups SET default_color_rgb = NULL;`);
    const before = colorsByIdentity(dbi);
    expect(applyDefaultColors(dbi)).toBe(0);
    newAccount(dbi, "cash_eqs__dap", "import:synthetic|zz");
    applyDefaultColors(dbi);
    const after = colorsByIdentity(dbi);
    expect(after.groups).toEqual(before.groups);
    expect(after.accounts.slice(0, -1)).toEqual(before.accounts);
  });

  it("follow an account when a document changes its key or its bucket, and only a default does", () => {
    const dbi = newInstall();
    const { id, color } = newAccount(dbi, "credit_cards__credit_card", "import:synthetic|newer");
    const rekey = (to: string) => keepingDefaultAccountColor(dbi, id, () => dbi.prepare(`UPDATE accounts SET import_key = ? WHERE id = ?`).run(to, id));
    rekey("import:synthetic|older");
    const asOlder = newInstall();
    expect(accountColor(dbi, id)).toBe(newAccount(asOlder, "credit_cards__credit_card", "import:synthetic|older").color);

    keepingDefaultAccountColor(dbi, id, () => dbi.prepare(`UPDATE accounts SET asset_group_id = (SELECT id FROM asset_groups WHERE slug = 'cash_eqs__dap') WHERE id = ?`).run(id));
    expect(accountColor(dbi, id)).not.toBe(color);

    dbi.prepare(`UPDATE accounts SET color_rgb = '1,2,4' WHERE id = ?`).run(id);
    rekey("import:synthetic|newer");
    expect(accountColor(dbi, id)).toBe("1,2,4");
    dbi.prepare(`UPDATE accounts SET color_rgb = ?, default_color_rgb = NULL WHERE id = ?`).run(color, id);
    rekey("import:synthetic|older");
    expect(accountColor(dbi, id)).toBe(color);
  });

  it("throw for an account on a tree the palette does not cover", () => {
    const dbi = newInstall();
    dbi.prepare(`INSERT INTO asset_groups (slug, label) VALUES ('vitest_no_palette', 'x')`).run();
    expect(() => newAccount(dbi, "vitest_no_palette", "import:synthetic|orphan")).toThrow(/no asset group of the default palette/);
  });
});
