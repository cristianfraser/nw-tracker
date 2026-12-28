import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import fc from "fast-check";
import { mutedToneOf } from "nw-tracker-contracts/defaultPalette";
import type { RecolorDefaults } from "nw-tracker-contracts/requests/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountColorFields, getAccountColorRgb, storedAccountColorRgb } from "./accountDrawnColors.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { removeAccountPlacement } from "./accountPlacement.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { accountsUnder, groupHueRgb, loadColorTree } from "./colorTree.js";
import { db } from "./db.js";
import { applyDefaultColors, onDefaultColor } from "./defaultColors.js";
import { demoWriteAllowedByPolicy } from "./demoWritePolicy.js";
import { updateAccountColorRgb, updatePortfolioGroupColorRgb } from "./entityColors.js";
import { createImportedAccount } from "./importedAccounts.js";
import { InputError } from "./inputError.js";
import { getNavChartGroupNodeBySlug } from "./navTree.js";
import { orderingCloseYmd, priorMonthEndYmd } from "./periodAnchorDates.js";
import { listPortfolioGroupAccountsForApi } from "./portfolioGroupAccountsApi.js";
import { applyRecolor, recolorPreview } from "./recolorDefaults.js";
import { registerAccountsRoutes } from "./routes/accounts.js";

/** Ten savings accounts larger than the test person's, by size, and one that holds nothing. */
const ids: number[] = [];
const at = (n: number): number => {
  const id = ids[n];
  if (id === undefined) throw new Error(`no fixture ${n}`);
  return id;
};

beforeAll(() => {
  for (let i = 0; i < 11; i++) {
    const id = createImportedAccount({ assetGroupSlug: "cash_eqs__fondo_reserva", name: `vitest-drawn ${i}`, importKey: `import:vitest-drawn|n=${i}` });
    ids.push(id);
    if (i < 10) db.prepare(`INSERT INTO valuations (account_id, as_of_date, value) VALUES (?, '2026-01-31', ?)`).run(id, 1e12 * (20 - i));
  }
});
afterAll(() => {
  for (const id of ids) {
    removeAccountPlacement(id);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
});

const groupTone = (id: number): string => {
  const account = loadColorTree(db).accountById.get(id);
  if (!account) throw new Error(`account ${id} is not in the colour tree`);
  return mutedToneOf(groupHueRgb(account.group));
};

describe("the colour an account is drawn in", () => {
  it("is its own for the eight largest of a crowded bucket and its group's muted tone for the rest", () => {
    for (let i = 0; i < 8; i++) expect(getAccountColorRgb(at(i)), `${i}`).toBe(storedAccountColorRgb(at(i)));
    // The two smallest, and the one that holds nothing.
    for (const i of [8, 9, 10]) {
      expect(getAccountColorRgb(at(i)), `${i}`).toBe(groupTone(at(i)));
      expect(accountColorFields(at(i))).toEqual({ color_rgb: groupTone(at(i)), stored_color_rgb: storedAccountColorRgb(at(i)) });
    }
    expect(accountColorFields(at(0))).toEqual({ color_rgb: storedAccountColorRgb(at(0)) });
  });

  it("ranks an account with nothing at the last month's end by the last closed day, and never by today", () => {
    const young = at(10);
    const mark = db.prepare(`INSERT INTO valuations (account_id, as_of_date, value) VALUES (?, ?, 9e13)`);
    mark.run(young, chileCalendarTodayYmd());
    expect(getAccountColorRgb(young)).toBe(groupTone(young));
    mark.run(young, orderingCloseYmd());
    // On the first of a month the last closed day is the month's end itself: the same answer.
    expect(getAccountColorRgb(young)).toBe(storedAccountColorRgb(young));
    // It takes the place of the smallest of the eight.
    expect(getAccountColorRgb(at(7))).toBe(groupTone(at(7)));
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(young);
  });

  it("is the same in the tree and in an account list, with the stored one beside it", async () => {
    const node = getNavChartGroupNodeBySlug("cash_savings");
    const leaf = node?.children.find((c) => c.account_id === at(9));
    expect(leaf).toMatchObject({ color_rgb: groupTone(at(9)), stored_color_rgb: storedAccountColorRgb(at(9)) });
    const row = (await listPortfolioGroupAccountsForApi("cash_eqs")).find((r) => r.id === at(9));
    expect(row).toMatchObject({ color_rgb: groupTone(at(9)), stored_color_rgb: storedAccountColorRgb(at(9)) });
  });

  it("is never muted for a colour a person picked, nor for one from before defaults were kept", () => {
    const given = storedAccountColorRgb(at(9));
    updateAccountColorRgb(at(9), "12,200,40");
    expect(getAccountColorRgb(at(9))).toBe("12,200,40");
    updateAccountColorRgb(at(9), given);
    expect(getAccountColorRgb(at(9))).toBe(given);
    // On a default again, for the tests after this one (they run in any order).
    updateAccountColorRgb(at(9), null);
    expect(getAccountColorRgb(at(9))).toBe(groupTone(at(9)));
  });
});

describe("the accounts that keep their colour", () => {
  /** Runs `check` with fixture `n` holding `value` at the end of January, then puts back what it held. */
  const holding = (n: number, value: number, check: () => void, currency = "clp") => {
    const set = db.prepare(`UPDATE valuations SET value = ?, currency = ? WHERE account_id = ? AND as_of_date = '2026-01-31'`);
    set.run(value, currency, at(n));
    try {
      check();
    } finally {
      set.run(1e12 * (20 - n), "clp", at(n));
    }
  };

  it("are the largest by size, a debt too", () => {
    holding(9, -9e13, () => {
      expect(getAccountColorRgb(at(9))).toBe(storedAccountColorRgb(at(9)));
      expect(getAccountColorRgb(at(7))).toBe(groupTone(at(7)));
    });
  });

  it("are the same on every install when two are of one size: their key decides", () => {
    // Fixtures 7 and 9 hold the same: the last loud place is the one with the lower key, whichever row is older.
    const rekey = db.prepare(`UPDATE accounts SET import_key = ? WHERE id = ?`);
    holding(9, 1e12 * 13, () => {
      expect([7, 9].map((n) => getAccountColorRgb(at(n)) === storedAccountColorRgb(at(n)))).toEqual([true, false]);
      rekey.run("import:vitest-drawn|a", at(9));
      try {
        expect([7, 9].map((n) => getAccountColorRgb(at(n)) === storedAccountColorRgb(at(n)))).toEqual([false, true]);
      } finally {
        rekey.run("import:vitest-drawn|n=9", at(9));
      }
    });
  });

  it("are found without an account whose value cannot be worked out, which stops no colour", () => {
    holding(
      0,
      5e12,
      () => {
        expect(() => accountMarkClpAtYmd(at(0), priorMonthEndYmd(chileCalendarTodayYmd()))).toThrow();
        expect(getAccountColorRgb(at(0))).toBe(groupTone(at(0)));
        expect(getAccountColorRgb(at(8))).toBe(storedAccountColorRgb(at(8)));
        expect(getNavChartGroupNodeBySlug("cash_savings")).not.toBeNull();
      },
      "usd"
    );
  });

  it("leave the small ones the quiet tone of a group colour a person picked", () => {
    const group = db.prepare(`SELECT color_rgb, default_color_rgb FROM portfolio_groups WHERE slug = 'cash_savings'`).get() as { color_rgb: string | null; default_color_rgb: string | null };
    const before = getAccountColorRgb(at(9));
    try {
      updatePortfolioGroupColorRgb("cash_savings", "220,40,160");
      expect(getNavChartGroupNodeBySlug("cash_savings")?.color_rgb).toBe("220,40,160");
      expect(getAccountColorRgb(at(9))).toBe(mutedToneOf("220,40,160"));
      expect(getAccountColorRgb(at(9))).not.toBe(before);
    } finally {
      db.prepare(`UPDATE portfolio_groups SET color_rgb = ?, default_color_rgb = ? WHERE slug = 'cash_savings'`).run(group.color_rgb, group.default_color_rgb);
    }
  });

  it("get a default colour again when a picked one is cleared", () => {
    const row = () => db.prepare(`SELECT color_rgb, default_color_rgb FROM accounts WHERE id = ?`).get(at(3)) as { color_rgb: string | null; default_color_rgb: string | null };
    updateAccountColorRgb(at(3), "12,200,40");
    expect(row()).toEqual({ color_rgb: "12,200,40", default_color_rgb: null });
    const cleared = updateAccountColorRgb(at(3), null);
    expect(onDefaultColor(row())).toBe(true);
    expect(cleared?.color_rgb).toBe(row().color_rgb);
    expect(row().color_rgb).not.toBe("12,200,40");
  });
});

describe("new default colours on request", () => {
  const none: RecolorDefaults = { account_ids: [], group_slugs: [] };
  /** What the test database's own rows hold comes back: only the answer is kept. */
  const rolledBack = <T>(fn: () => T): T => {
    let out: T | undefined;
    const undo = new Error("undo");
    try {
      db.transaction(() => {
        out = fn();
        throw undo;
      })();
    } catch (e) {
      if (e !== undo) throw e;
    }
    return out as T;
  };

  it("change an older colour only when it is ticked, and make it a default", () => {
    const older = at(9);
    rolledBack(() => {
      updateAccountColorRgb(older, "12,200,40");
      const item = (ticked: RecolorDefaults) =>
        recolorPreview(ticked).items.find((i) => i.kind === "account" && i.account_id === older);
      expect(item(none)).toMatchObject({ on_default: false, color_rgb: "12,200,40", next_color_rgb: null });
      const next = item({ account_ids: [older], group_slugs: [] })?.next_color_rgb;
      expect(next).not.toBeNull();
      // Looking changes nothing.
      expect(storedAccountColorRgb(older)).toBe("12,200,40");

      applyRecolor(none);
      expect(storedAccountColorRgb(older)).toBe("12,200,40");
      expect(applyRecolor({ account_ids: [older], group_slugs: [] }).changed).toBeGreaterThan(0);
      expect(recolorPreview(none).items.find((i) => i.kind === "account" && i.account_id === older)?.on_default).toBe(true);
      expect(applyRecolor(none).changed).toBe(0);
    });
  });

  it("come out the same whatever the colours before them, and once: neither the next ingest run nor asking again moves one", () => {
    const rgb = fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255)).map((c) => c.join(","));
    const stored = () => loadColorTree(db).buckets.flatMap((b) => [b, ...accountsUnder(b)]).map((n) => [n.id, n.color_rgb]);
    const dealtOver = (colors: readonly string[]) => {
      let dealt: unknown;
      rolledBack(() => {
        // As an install from before the defaults: no row says its colour is one.
        const tree = loadColorTree(db);
        const old = (i: number) => colors[i % colors.length];
        tree.groups.forEach((g, i) => db.prepare(`UPDATE ${g.table} SET color_rgb = ?, default_color_rgb = NULL WHERE id = ?`).run(old(i), g.id));
        [...tree.accountById.keys()].forEach((id, i) => db.prepare(`UPDATE accounts SET color_rgb = ?, default_color_rgb = NULL WHERE id = ?`).run(old(i), id));
        expect(applyDefaultColors(db)).toBe(0);
        const all = { account_ids: [...tree.accountById.keys()], group_slugs: tree.groups.map((g) => g.slug) };
        const shown = recolorPreview(all).items;
        applyRecolor(all);
        expect(recolorPreview(none).items.map((i) => i.color_rgb)).toEqual(shown.map((i) => i.next_color_rgb));
        expect(applyDefaultColors(db)).toBe(0);
        expect(applyRecolor(all).changed).toBe(0);
        dealt = stored();
      });
      return dealt;
    };
    const first = dealtOver(["40,90,200"]);
    fc.assert(fc.property(fc.array(rgb, { minLength: 1, maxLength: 9 }), (colors) => {
      expect(dealtOver(colors)).toEqual(first);
    }), { numRuns: 15 });
  });

  it("are asked for over the API: a preview that stores nothing, and a 400 for a body, an account or a group it does not know", async () => {
    const app = express();
    app.use(express.json());
    registerAccountsRoutes(app);
    // As the server's own error middleware answers a refused input.
    app.use(((err, _req, res, _next) => {
      res.status(err instanceof InputError ? 400 : 500).json({ error: String(err) });
    }) as express.ErrorRequestHandler);
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const post = (path: string, body: unknown) =>
        fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/colors/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const before = storedAccountColorRgb(at(0));
      const preview = await post("recolor-preview", { account_ids: [], group_slugs: [] });
      expect(preview.status).toBe(200);
      expect(await preview.json()).toEqual(recolorPreview({ account_ids: [], group_slugs: [] }));
      expect(storedAccountColorRgb(at(0))).toBe(before);
      for (const path of ["recolor-preview", "recolor"]) {
        expect((await post(path, { account_ids: [999_999_999], group_slugs: [] })).status).toBe(400);
        expect((await post(path, { account_ids: [], group_slugs: ["vitest_none"] })).status).toBe(400);
        expect((await post(path, { account_ids: "all" })).status).toBe(400);
        // The hosted demo's visitors share one database.
        expect(demoWriteAllowedByPolicy("POST", `/api/colors/${path}`)).toBe(false);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
