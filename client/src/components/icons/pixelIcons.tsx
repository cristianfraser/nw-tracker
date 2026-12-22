import { pixelIcon, pixelIconFromRows } from "./pixelIcon";

/*
 * The pixel tier: icons shown at 12 px and under are drawn cell by cell, one cell per screen pixel,
 * at one fixed size each (ICONS.md). Never scale one: a size that has no drawing gets its own.
 * The calendar, the cards and the check are redrawn smaller from Memory Icons (Pictogrammers,
 * Apache 2.0, a 22 px set); see THIRD_PARTY_ICONS.md.
 */

/** Money coming in, at 9 px: an arrow pointing down and right. */
export const ArrowInPixelIcon = pixelIcon(9, 9, "M1 1h2v1h-2zM2 2h2v1h-2zM3 3h2v1h-2zM7 3h1v1h-1zM4 4h2v1h-2zM7 4h1v1h-1zM5 5h3v1h-3zM6 6h2v1h-2zM3 7h5v1h-5z");

/** A calendar page at 12 px: a day. After Memory «calendar». */
export const CalendarPixelIcon = pixelIconFromRows([
  "............",
  "...#....#...",
  "..########..",
  ".#........#.",
  ".##########.",
  ".#........#.",
  ".#........#.",
  ".#.....##.#.",
  ".#.....##.#.",
  ".#........#.",
  "..########..",
  "............",
]);

/** The open / close chevron at 11 px (points down: open): 7 cells wide, centred on the grid so a quarter turn keeps it in place. */
export const ChevronPixelIcon = pixelIcon(11, 11, "M2 3h1v1h-1zM8 3h1v1h-1zM2 4h2v1h-2zM7 4h2v1h-2zM3 5h2v1h-2zM6 5h2v1h-2zM4 6h3v1h-3zM5 7h1v1h-1z");

/** Today's day in a header cell, at 5 × 3 px. */
export const TodayPixelIcon = pixelIconFromRows(["#####", ".###.", "..#.."]);

/** A range that starts before what is shown, at 4 × 7 px. */
export const CutLeftPixelIcon = pixelIconFromRows(["...#", "..##", ".###", "####", ".###", "..##", "...#"]);

/** A range that goes on past what is shown. */
export const CutRightPixelIcon = pixelIconFromRows(["#...", "##..", "###.", "####", "###.", "##..", "#..."]);

/** A check at 9 px: paid, done. After Memory «check». */
export const CheckPixelIcon = pixelIconFromRows([
  ".........",
  ".........",
  ".......#.",
  "......##.",
  ".#...##..",
  ".##.##...",
  "..###....",
  "...#.....",
  ".........",
]);

/** A payment card at 10 × 7 px, its stripe across the top: a card's close. A mark, so it fills its box. After Memory «credit-card». */
export const CardPixelIcon = pixelIconFromRows([
  ".########.",
  "#........#",
  "##########",
  "##########",
  "#........#",
  "#........#",
  ".########.",
]);

/** The payment card standing on its short edge, 7 × 10 px: a card's close on the ruler, never read as a range bar. After Memory «credit-card». */
export const CardUprightPixelIcon = pixelIconFromRows([
  ".#####.",
  "#.##..#",
  "#.##..#",
  "#.##..#",
  "#.##..#",
  "#.##..#",
  "#.##..#",
  "#.##..#",
  "#.##..#",
  ".#####.",
]);
