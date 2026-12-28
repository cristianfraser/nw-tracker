import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  colorDistance,
  contrastOnDarkSurface,
  DEFAULT_PALETTE_RGB,
  HARMONY_CROWDED_DISTANCE,
  HARMONY_FOREIGN_DISTANCE,
  HARMONY_MIN_DISTANCE,
  harmonyColors,
  type HarmonyAccount,
  type HarmonyBucket,
  type HarmonyGroup,
} from "./defaultPalette.js";

const palette = (slug: string): string => {
  const rgb = DEFAULT_PALETTE_RGB[slug];
  if (rgb === undefined) throw new Error(`no palette entry ${slug}`);
  return rgb;
};
const BUCKETS = ["cash_eqs", "real_estate", "brokerage", "retirement", "liabilities"];
const channel = fc.integer({ min: 0, max: 255 });
const picked = fc.tuple(channel, channel, channel).map((c) => c.join(","));

/** A bucket of the palette with up to `most` accounts over its own rows, its groups' and a sub-group's; `kept` is where a kept colour comes from. */
const bucketOf = (most: number, kept: fc.Arbitrary<string | null>): fc.Arbitrary<HarmonyBucket> =>
  fc
    .record({
      slug: fc.constantFrom(...BUCKETS),
      keys: fc.uniqueArray(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 1, maxLength: most }),
      places: fc.infiniteStream(fc.nat(4)),
      keeps: fc.infiniteStream(kept),
      follows: fc.boolean(),
    })
    .map(({ slug, keys, places, keeps, follows }) => {
      const at: HarmonyAccount[][] = [[], [], [], [], []];
      for (const key of keys) at[places.next().value ?? 0]?.push({ id: `account:${key}`, rgb: keeps.next().value ?? null });
      const group = (n: number, groups: HarmonyGroup[] = [], rgb: HarmonyGroup["rgb"] = null): HarmonyGroup => ({ id: `group:${n}`, rgb, accounts: at[n] ?? [], groups });
      return {
        id: `group:${slug}`,
        rgb: palette(slug),
        accounts: at[0] ?? [],
        groups: [group(1, [group(4)]), group(2, [], slug === "brokerage" ? palette("brokerage_crypto") : null), group(3, [], follows ? "follows" : null)],
        foreign: [...BUCKETS.filter((b) => b !== slug), "inversiones", ...(slug === "liabilities" ? [] : ["liabilities_credit_card"])].map(palette),
        manyHues: slug === "brokerage",
      };
    });
const reversed = (b: HarmonyBucket): HarmonyBucket => {
  const flip = (g: HarmonyGroup): HarmonyGroup => ({ ...g, accounts: [...g.accounts].reverse(), groups: [...g.groups].reverse().map(flip) });
  return { ...b, accounts: [...b.accounts].reverse(), groups: [...b.groups].reverse().map(flip) };
};
const accountsOf = (g: Pick<HarmonyGroup, "accounts" | "groups">): HarmonyAccount[] => [...g.accounts, ...g.groups.flatMap(accountsOf)];
const none = fc.constant(null);
const closest = (colors: readonly string[]): number =>
  Math.min(Infinity, ...colors.flatMap((a, i) => colors.slice(i + 1).map((b) => colorDistance(a, b))));

describe("the default colours of a bucket", () => {
  it("do not depend on the order of its groups and accounts", () => {
    fc.assert(
      fc.property(bucketOf(30, fc.option(picked, { freq: 2 })), (bucket) => {
        const sorted = (b: HarmonyBucket) => [...harmonyColors(b)].sort();
        expect(sorted(reversed(bucket))).toEqual(sorted(bucket));
      })
    );
  });

  it("read on the dark surface and stay clear of every other bucket's colour", () => {
    fc.assert(
      fc.property(bucketOf(40, none), (bucket) => {
        const given = [bucket.rgb, palette("brokerage_crypto")];
        for (const [id, rgb] of harmonyColors(bucket)) {
          if (given.includes(rgb)) continue;
          expect(contrastOnDarkSurface(rgb), id).toBeGreaterThanOrEqual(3);
          for (const other of bucket.foreign) expect(colorDistance(rgb, other), `${id} ${rgb} ${other}`).toBeGreaterThanOrEqual(HARMONY_FOREIGN_DISTANCE);
        }
      })
    );
  });

  it("are told apart: no two accounts alike while the bucket has room", () => {
    fc.assert(
      fc.property(bucketOf(40, none), (bucket) => {
        const colors = harmonyColors(bucket);
        const accounts = accountsOf(bucket);
        const least = closest(accounts.map((a) => colors.get(a.id) ?? ""));
        if (bucket.manyHues) expect(least).toBeGreaterThanOrEqual(HARMONY_CROWDED_DISTANCE);
        if (bucket.manyHues && accounts.length <= 12) expect(least).toBeGreaterThanOrEqual(HARMONY_MIN_DISTANCE);
        if (accounts.length <= 20) expect(least).toBeGreaterThanOrEqual(HARMONY_CROWDED_DISTANCE);
      })
    );
  });

  it("keep the colours that are given, and give one new account a free one", () => {
    fc.assert(
      fc.property(bucketOf(20, none), fc.nat(), (bucket, n) => {
        const accounts = accountsOf(bucket);
        const added = accounts[n % accounts.length]?.id;
        const before = harmonyColors(bucket);
        const keep = (g: HarmonyGroup): HarmonyGroup => ({
          ...g,
          rgb: g.rgb === "follows" ? g.rgb : (before.get(g.id) ?? null),
          accounts: g.accounts.map((a) => ({ id: a.id, rgb: a.id === added ? null : (before.get(a.id) ?? null) })),
          groups: g.groups.map(keep),
        });
        const root = keep({ ...bucket, rgb: null });
        const after = harmonyColors({ ...bucket, accounts: root.accounts, groups: root.groups });
        for (const [id, rgb] of before) if (id !== added) expect(after.get(id)).toBe(rgb);
        const others = accounts.filter((a) => a.id !== added).map((a) => colorDistance(after.get(added ?? "") ?? "", after.get(a.id) ?? ""));
        if (bucket.manyHues) expect(Math.min(Infinity, ...others)).toBeGreaterThanOrEqual(HARMONY_CROWDED_DISTANCE);
      })
    );
  });

  it("answer for any colours a person has picked, however many", () => {
    fc.assert(
      fc.property(bucketOf(40, fc.option(picked)), picked, fc.array(picked, { maxLength: 6 }), (bucket, rgb, foreign) => {
        const colors = harmonyColors({ ...bucket, rgb, foreign });
        for (const a of accountsOf(bucket)) {
          if (a.rgb !== null) expect(colors.get(a.id)).toBe(a.rgb);
          else expect(contrastOnDarkSurface(colors.get(a.id) ?? "")).toBeGreaterThanOrEqual(3);
        }
      })
    );
  });

  it("vary within one group, so that three stocks beside each other are not three oranges", () => {
    const accounts = Array.from({ length: 8 }, (_, i) => ({ id: `account:synthetic ${i}`, rgb: null }));
    const colors = harmonyColors({ id: "b", rgb: palette("brokerage"), accounts, groups: [], foreign: [palette("inversiones")], manyHues: true });
    expect(closest(accounts.map((a) => colors.get(a.id) ?? ""))).toBeGreaterThanOrEqual(0.08);
  });
});
