# Brief: date ranges on the dashboard «Calendario» tile

You are making ONE static HTML mockup of one design direction. Four agents each do a different
direction; the user compares them side by side, so follow the shared parts exactly.

## Output

- Write exactly one file: `docs/mockups/calendar-ranges/<your file name>.html` (name given in your task).
- Self-contained static HTML: `<link rel="stylesheet" href="base.css">` plus your own `<style>`.
  Inline SVG for icons (no icon fonts, no CDN scripts, no frameworks). A few lines of vanilla JS
  are fine (a hover, a toggle).
- Do not edit any other file, do not touch `base.css`, do not run git, do not start servers,
  do not run tests. Read-only on the rest of the repo.
- When done, reply with: the file path and a 3-line description of what you drew.

## What the tile is today

The home dashboard tile «Calendario» (title links to `/calendar`). Read, for reference only:
- `client/src/components/dashboard/UpcomingPaymentsPanel.tsx` (the component)
- `client/src/components/dashboard/DashboardFlowsSummary.module.css` (from `.upcomingTile` on: its real look)
- `client/src/pages/CalendarPage.tsx` (the full calendar page, for context)
- `docs/calendar-plan.md` and `docs/mockups/calendar-mockups-round2.html` (earlier design rounds)

Its shape: the next **two months**, each a small block with the month name and the month's total
of payments beside it. Under it, one line per item: label on the left, «el 15» (day of month) in a
narrow column, an optional breathing dot (today/tomorrow), the amount right-aligned in mono.
- Payments (cards, mortgage, gastos comunes): normal text, counted in the month's total.
- Money coming in (expected salary): «+$amount», never in the total.
- Notes, muted: a card close («Cierre · Santander ·0000», the bill so far in muted italics) and a
  delivery (small parcel icon + store name, no amount).

Every item today has exactly ONE day.

## The problem to solve

A new kind of event has a **date range**: a bank promotion such as «3 cuotas sin interés en todo»
valid 2026-11-27 → 2026-12-31. It has no amount. Later other ranges may join (a delivery's window
«entre el 3 y el 7», a promo of a specific store, a holiday week), so the design should hold more
than one range at once.

Things the design must answer:
1. Where does an **ongoing** range show (it started before today and is still valid)? It has no
   «day» in the month in the usual sense.
2. How does it read its **end** («hasta el 31», «quedan 28 días»)? The end is the useful part.
3. A range that **starts later** this month or next: where, and how does it differ from an ongoing one?
4. A range that **spans both months** shown: once, or in each month?
5. It must not be mistaken for a payment: no amount, not in the total.

## Hard constraints

- Dark theme only, tokens from `base.css` used literally. Numbers and dates in `.mono`, tabular.
- Show the tile in `.tile.tile--rail` (≈416 px, the usual dashboard width) and `.tile.tile--phone`
  (≈345 px) inside `.mock-stage`, each with a `.mock-frame-label`. Add `.tile--wide` only if your
  direction changes shape when wider.
- Colour means gain/loss only; `--negative` only for overdue/late. A promotion may use `--accent`
  or a neutral tint, never red/green. Colour is never the only signal.
- Full dates ISO `YYYY-MM-DD`; inside a month block «el 15» style is fine. Chilean numbers: `.`
  thousands, `,` decimals; pesos have no decimals.
- UI labels in Spanish, leave room for longer English.
- The repo is public: only the synthetic data below. Card ending ·0000.
- The server sends each event's `date` (first day) and `date_to` (last day) and whether it is
  ongoing; the client never derives ranges. You may note that in a caption.

## Page scaffold

```html
<h1 class="mock-title">B · Range strip above the months</h1>
<p class="mock-idea">One or two sentences: the idea and its main trade-off.</p>
<div class="mock-stage">
  <div><p class="mock-frame-label">Dashboard (≈416 px)</p><div class="tile tile--rail"><h2>Calendario</h2>…</div></div>
  <div><p class="mock-frame-label">Teléfono (≈345 px)</p><div class="tile tile--phone"><h2>Calendario</h2>…</div></div>
</div>
```

Below the stage add a short «Notas» list (3–5 bullets, `.muted`, small): what changes, what the
full `/calendar` page would do to match, open questions.

## Data to draw (today is 2026-12-03)

**Diciembre 2026** — total $1.284.500
| Day | Item | Amount | Kind |
|---|---|---|---|
| 05 | Santander ·0000 | $612.300 | card payment |
| 05 | Hipoteca · Banco Hipotecario | $498.200 | mortgage |
| 10 | Gastos comunes · Depto | $174.000 | bill |
| 04 | Tienda Aurora (parcel) | — | delivery note; tomorrow → breathing dot |
| 22 | Cierre · Santander ·0000 | $205.400 (muted italic) | close note |
| 30 | Sueldo · Constructora Andina SpA | +$2.350.000 | incoming |

**Enero 2027** — total $1.190.700
| Day | Item | Amount | Kind |
|---|---|---|---|
| 05 | Santander ·0000 | $518.500 | card payment |
| 05 | Hipoteca · Banco Hipotecario | $498.200 | mortgage |
| 10 | Gastos comunes · Depto | $174.000 | bill |
| 30 | Sueldo · Constructora Andina SpA | +$2.350.000 | incoming |

**Ranges** (no amounts)
| From | To | Name | State |
|---|---|---|---|
| 2026-11-27 | 2026-12-31 | 3 cuotas sin interés en todo · Santander | ongoing (28 days left) |
| 2026-12-12 | 2026-12-14 | 6 cuotas sin interés · Electro Sur · Santander | starts later this month |
| 2026-12-26 | 2027-01-04 | Envío Tienda Aurora (entre el 26 y el 4) | delivery window across both months |

Each range links to a page (the promo's bank page opens in a new tab; the delivery to its shipment).
