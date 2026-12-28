import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { mutedToneOf } from "nw-tracker-contracts/defaultPalette";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountColorFields, accountRowColorFields, getAccountColorRgb, storedAccountColorRgb } from "./accountDrawnColors.js";
import { removeAccountPlacement } from "./accountPlacement.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { groupHueRgb, loadColorTree } from "./colorTree.js";
import { db } from "./db.js";
import { updateAccountColorRgb } from "./entityColors.js";
import { createImportedAccount } from "./importedAccounts.js";
import { InputError } from "./inputError.js";
import { getNavChartGroupNodeBySlug } from "./navTree.js";
import { orderingCloseYmd } from "./periodAnchorDates.js";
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
    expect(accountRowColorFields(at(9), null)).toEqual({ color_rgb: null });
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
  });
});

describe("new default colours on request", () => {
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
    const none = { account_ids: [], group_slugs: [] };
    rolledBack(() => {
      updateAccountColorRgb(older, "12,200,40");
      const item = (ticked: typeof none | { account_ids: number[]; group_slugs: string[] }) =>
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
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
