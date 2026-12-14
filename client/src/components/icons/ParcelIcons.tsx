import { pixelIconFromRows } from "./pixelIcon";

/*
 * The parcel: a box seen from a corner, from Pixelarticons «package» (Gerrit Halfmann, MIT; see
 * THIRD_PARTY_ICONS.md). The 12 px drawing is that icon with every two of its 24 units as one
 * cell; the 9 px one is redrawn from it. No size prop on purpose.
 */

/** A parcel at 12 px (a delivery). */
export const ParcelIcon = pixelIconFromRows([
  "............",
  ".....##.....",
  "...##..##...",
  ".##..##..##.",
  ".#.##..##.#.",
  ".#...##...#.",
  ".#....#...#.",
  ".#....#...#.",
  ".##...#..##.",
  "...##.###...",
  ".....##.....",
  "............",
]);

/** A parcel at 9 px (a calendar day cell, a tick on the ruler). */
export const ParcelSmallIcon = pixelIconFromRows([
  ".........",
  "...###...",
  ".##...##.",
  ".#.###.#.",
  ".#..#..#.",
  ".#..#..#.",
  ".##.#.##.",
  "...###...",
  ".........",
]);
