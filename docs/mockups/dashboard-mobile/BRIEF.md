# Dashboard redesign, mobile first: brief

Mockups only, with synthetic figures (pesos at full magnitude, so the fit tests are honest). Nothing here is real data.

## Asked (2026-12-19)
- Two-column cards on the phone (390 px still fits two).
- A lighter glance on the phone: day and current month are the main info; year, total and deposits can hide.
- On the phone the charts go near the end; Upcoming (calendar) and Latest movements come 2nd and 3rd.
- Desktop: digital clocks for Chile, New York (and Korea), plus a small activity feed in the free space. Keep the feed on the phone?
- Show the % change beside the absolute P/L, maybe with a toggle; maybe only % on the phone at first.

## Fit test
At 390 / 375 / 360 px a half-width card is about 177 / 170 / 162 px. A 12-character peso balance in mono at ~1rem is about 120 px, so it fits. The day Δ does **not** fit on the balance row: it goes on its own line, keyed «D» / «M».

## What a build would touch (not done)
- `dashboardLayout.ts` says nothing reorders tiles and DOM order is reading order. A phone-only order (C1) can still be CSS only: a `grid-template-areas` / `order` per breakpoint on the page grid. The cost is that focus and screen-reader order keep following the DOM (desktop order), which is acceptable on a phone. The comment in `dashboardLayout.ts` would change to say the phone tier places tiles by area.
- The % per period must come from the server's card metrics payload (`card_metrics_by_slug`), never be derived in the client. Liabilities and zero-opening periods need a stated «no %».
- A $ | % preference belongs with the display preferences (`DisplayPreferencesContext`, localStorage), with a per-device default (phone %, desktop $) if wanted.
- Clocks: market hours and holidays come from the server's session data (`market-sessions`), not from constants in the client. The time is a client clock.
- Activity feed: reads `GET /api/messages/attention` + the last jobs (as on `/panel/activity`). Hidden «Resolve» actions stay on that page.
- New UI copy goes through `master.json` (es + en). Spanish labels are longer: «Bienes raíces», «Jubilación».

## Open questions
1. Grid: hero + 2×3 (A1) or everything in two columns (A3)?
2. Phone density: D + M rows (A1), or one period switch (A4)? Where do year and total go: the C4 sheet, or the group page?
3. %: chip (B2), a global switch (B3), or both lines (B5)? Should the phone default to %?
4. Live lists: stacked (C1) or tabbed (C2)? Activity as a feed (C1) or a banner only (C3)?
5. Desktop gap ①: clocks (D1), timeline (D2) or attention (D3)?

## Design review (a Fable model, 2026-12-19): its picks
1. A1 (hero + 2×3), with A6's sparkline in the hero, intraday rather than 30 days.
2. D + M rows; year and total in the C4 sheet. A4's switch hides the day.
3. Hero shows $ and the % chip together (B2); buckets stay $, with a global switch labelled «Δ $ | Δ %». It doesn't recommend % on the phone by default (real estate +0,02 % reads as noise), but A2 is worth a week's trial.
4. Upcoming and Movements stacked (C1). Activity only as the C3 banner.
5. Desktop gap ①: the D2 timeline. D1's clocks outrank the money (no seconds; label size).
Also: one meaning for a card tap (the sheet). Targets of at least 44 px. Contrast of the D/M keys. A larger-text fallback to one column. `prefers-reduced-motion` for the ticker. Key the Upcoming strip's marks. Page E applies these.
