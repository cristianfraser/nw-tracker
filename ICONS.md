# Icons (nw-tracker)

The spec for the client's icons. Read it before adding or changing one; update it when a rule
changes. The components are in `client/src/components/icons/`; the sets' licences and what was
taken from each are in `THIRD_PARTY_ICONS.md`.

## Origin

December 2026. The regular icons are Lucide's drawings, with Tabler's where the user preferred
them, copied as they ship (picked by the user from a side-by-side page of seven sets). The small
marks are pixel drawings: the parcel from Pixelarticons, the calendar, the cards and the check
redrawn smaller from Memory Icons, the money-in arrow and the chevron the app's own. A regular
icon is never scaled down into a small slot: a small slot has its own pixel drawing.

## Rules: regular tier

- The set's own canvas and weight: 24 × 24 units, stroke 2 in `currentColor`, round caps and
  joins, `fill="none"` (`iconSvgProps`). Shown at 13 to 16 px through `size`, so a unit is about
  0.6 px and the stroke about 1.2 px: edges fall between pixels. Redrawing them on a 14-unit
  grid was set aside on purpose («use the icons as is first»).
- A new icon: Lucide first, Tabler when Lucide has none or the user prefers Tabler's. Copy the
  paths unchanged, name the source icon in the component's comment and add it to
  `THIRD_PARTY_ICONS.md`.
- The app's own drawings — the peso signs (`CashChangeIcon`, `NetWorthUpIcon`) — keep their
  14-unit canvas with a 1.17 stroke, the set's weight on screen (2 ÷ 24 × 14): `iconSvgProps(props, 14)`.
- The stroke width is not a prop (`IconProps` omits it).

## Rules: pixel tier

- For anything shown at 12 px or under. The canvas is the display size in cells, one cell = one
  screen pixel, `shape-rendering="crispEdges"`, filled cells in `currentColor`.
- Drawn as rows of `#` and `.` (`pixelIconFromRows`); the older ones are a path of unit cells
  (`pixelIcon`).
- A straight line is 1 cell thick; a diagonal is a stair, a tip ends in a single cell.
- One empty cell on every side. The two card marks are the exception: they fill their 10 × 7 and
  7 × 10 boxes on the calendar and the ruler.
- A pixel icon has no size prop. A new display size is a new drawing.
- A drawing taken from a pixel set says so in its comment («After Memory …») and is listed in
  `THIRD_PARTY_ICONS.md`; a set's icon at half its grid is a copy, anything else a redrawing.

## Sizes

| Tier | Canvas | Shown at | Where |
| --- | --- | --- | --- |
| Regular | 24 (own drawings 14) | 13 (expense rows, by CSS), 14 (tool buttons, info), ~15 (detalle rows, 1.4em), 16 (flows card, origin icons, ⋯) | everywhere else |
| Pixel | 9 | 9 | money-in arrow (ruler tick, calendar), check (calendar), parcel (calendar day cell, ruler tick) |
| Pixel | 11 | 11 | chevron (7 cells wide on the 11 grid) |
| Pixel | 12 | 12 | calendar (checking statement's day line), parcel (ruler lane, upcoming list, calendar line) |
| Pixel | 5 × 3, 4 × 7 | same | today's day and a range cut at an edge (the ruler drawn as a grid) |
| Pixel | 10 × 7, 7 × 10 | same | card close on the calendar; standing on its short edge on the ruler |

## Shared parts

- Peso sign (cash change), 14-unit canvas: `M9.6 4.9C9.25 3.9 8.25 3.25 7 3.25c-1.55 0-2.7.8-2.7 2 0 2.7 5.4 1.5 5.4 4.2 0 1.25-1.15 2.1-2.7 2.1-1.3 0-2.35-.6-2.75-1.6` with the bar `M7 1.5v11`.
  The net-worth icon's is the same shape drawn narrower around x = 5.
- The upright card is the flat one turned a quarter.

## Decisions

- Library drawings, not own ones: the user compared Lucide, Tabler, Phosphor, Iconoir,
  Pixelarticons, Memory and HackerNoon Pixel row by row and marked Lucide and Tabler most often.
  Bank, banknote and folder, where neither was marked, are Lucide's.
- The Δ is Tabler's «delta», the only explicit delta in the sets compared. Its base is narrowed (13 of 24 wide) at the user's request: an isosceles triangle.
- The parcel is Pixelarticons' «package», a box seen from a corner: at 12 px every two of its 24
  units are one cell; the 9 px one is redrawn from it.
- Memory's icons are drawn for 22 px with 2-unit lines that do not sit on an even grid, so they
  cannot be halved: the calendar, cards and check are redrawn at the app's sizes from them.
- The chevron and the money-in arrow stayed the app's own: the chevron already had Memory's
  shape, and the user marked no pixel arrow.
- The chevron stays pixel at every disclosure site, though the user had marked Lucide's in the
  comparison: seen in the app, the pixel one was kept (2026-12-14).
- Off-hours sessions are sunrise (pre-market), sunset (post-market) and moon (overnight), all
  Lucide's: a moonrise drawing of the app's own read too close to the moon.
- `NetWorthUpIcon` is a peso sign with a rising line (after Lucide «trending-up») as a badge on
  its bottom right; a mask cuts the sign back around the badge so the two never touch. The line's
  segments run at 45° so the square arrow tip sits centred on its last stretch.
- Lucide's «arrow-up-right» measures symmetric but looked unbalanced to the user: its tail is
  turned 1° clockwise about the tip (4° was too much).
- The card close on the ruler stands on its short edge so it is never read as a range bar or a
  payment's bar.
- The chevron is 7 × 5 cells centred on its 11 grid: its closed state is a −90° CSS rotation,
  and a quarter turn of an odd square grid lands every cell on a pixel.
- Left as they are, by choice: the ingest pipeline's status glyphs, the demo About glyphs, and
  characters used as marks (× close, ⋯, ▾ ▸, ›, ▲ ▼, ↗). Arrows and ▲ ▼ ◆ inside figures and
  prose are typography, not icons.

## Neighbors

Look at a new regular icon beside `CalendarIcon`, `ArrowDownRightIcon` and `CoinsIcon`; a new
pixel icon beside `CalendarPixelIcon` and `ArrowInPixelIcon`. The dev-only page
`client/icons-preview/` draws every component at its real sizes.

## A theme's small pixel icons

Under `--icon-set: pixel` each regular icon of `components/icons/` draws `smallPixelArt.ts` instead
(`themedIcon.tsx`): multi-colour, at 16, 13 or 9 px, centred in the line icon's box. A new regular
icon gets a drawing there; the letters and the selected / disabled states are in that file's header.
