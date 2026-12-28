/**
 * New default colours on request (`POST /api/colors/recolor`): what an install from before the harmony colours, or one whose
 * owner wants the defaults back, asks for from the control panel. The rows still on a default are dealt again, and so are the
 * older ones the person ticks; from then on those count as defaults. Nothing here runs by itself.
 */
import type { RecolorDefaults } from "nw-tracker-contracts/requests/accounts";
import type { RecolorPreviewItem, RecolorPreviewResponse, RecolorResponse } from "nw-tracker-contracts/dto/accounts";
import { type ColorTree, type ColorTreeGroup, loadColorTree, prettyRgbTripletForAccountId } from "./colorTree.js";
import { db } from "./db.js";
import { type DefaultColorChange, defaultColorsFor, onDefaultColor, storeDefaultColors } from "./defaultColors.js";
import { InputError } from "./inputError.js";

function plannedChanges(tree: ColorTree, ticked: RecolorDefaults): DefaultColorChange[] {
  const accounts = new Set(ticked.account_ids);
  const groups = new Set(ticked.group_slugs);
  for (const id of accounts) if (!tree.accountById.has(id)) throw new InputError(`account ${id} has no default colour`);
  for (const slug of groups) {
    // One without a colour follows its largest member, which is a choice too: it is not offered.
    if (!tree.groups.some((g) => g.slug === slug && g.color_rgb !== null)) throw new InputError(`group ${slug} has no colour to replace`);
  }
  return defaultColorsFor(tree, {
    account: (a) => accounts.has(a.id) || onDefaultColor(a),
    group: (g) => groups.has(g.slug) || onDefaultColor(g),
  });
}

export function recolorPreview(ticked: RecolorDefaults): RecolorPreviewResponse {
  const tree = loadColorTree(db);
  const next = new Map(plannedChanges(tree, ticked).map((c) => [c.node, c.color_rgb]));
  const itemsOf = (g: ColorTreeGroup, depth: number): RecolorPreviewItem[] => [
    ...(g.color_rgb === null && g.parent !== null
      ? []
      : [{ kind: "group" as const, slug: g.slug, label: g.label, label_i18n_key: g.label_i18n_key, depth, on_default: onDefaultColor(g), color_rgb: g.color_rgb, next_color_rgb: next.get(g) ?? null }]),
    ...g.accounts.map((a) => ({
      kind: "account" as const,
      account_id: a.id,
      label: a.name,
      depth: depth + 1,
      on_default: onDefaultColor(a),
      color_rgb: a.color_rgb ?? prettyRgbTripletForAccountId(a.id),
      next_color_rgb: next.get(a) ?? null,
    })),
    ...g.groups.flatMap((child) => itemsOf(child, depth + 1)),
  ];
  return { items: tree.buckets.flatMap((b) => itemsOf(b, 0)) };
}

export function applyRecolor(ticked: RecolorDefaults): RecolorResponse {
  return db.transaction(() => ({ changed: storeDefaultColors(db, plannedChanges(loadColorTree(db), ticked)) }))();
}
