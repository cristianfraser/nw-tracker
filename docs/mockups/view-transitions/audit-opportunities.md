# Motion audit: view-transition candidates and other opportunities

Method: Emil Kowalski's `find-animation-opportunities` (Gate) and `choreograph` (third-party text, methodology only). Read-only; nothing in the repo was edited. Feel cannot be judged from code: every verdict below is a code and frequency judgment, not a recording.

## Recon

- Stack: React 19.3, react-router 6 (`v7_startTransition`), CSS keyframes and transitions, `@number-flow/react`, Web Animations in two hooks. No motion library. No `ViewTransition` / `startViewTransition` anywhere yet.
- Existing tokens: `styles/motion.css` (`--reveal-*`, demo-oriented), plain `ease` / `ease-out` and 150-280ms everywhere. There is no shared `--ease-out` token (`cubic-bezier(0.23,1,0.32,1)`). Any accepted recipe below should add one.
- Product personality: a dense, functional dashboard for one person, used daily. The skill says a crisp dashboard earns fewer and subtler suggestions.
- Frequency map: strip cards, the accounts table, upcoming payments, the treemap and the sidebar are the app's core navigation (dozens to 100+ route changes a day). Modals, toasts and popovers are occasional.
- Relevant facts found:
  - A strip card links only through its title (`DashboardCardTitleRow` renders a `Link`; `CompactEntityCard` / `DetailedGroupCard` take `to`). The card body is not one link.
  - The treemap navigates from a JS handler (`ValueTreemap.tsx:240`), not a `Link`.
  - Upcoming payments and the accounts table use plain `Link`s on a name (`UpcomingPaymentsPanel.tsx:251/329/640`, `PortfolioNavAccountsSummaryTable.tsx:118`).
  - The destination paints its real layout at once and dims it (`Loadable`, opacity .55, inert) until its main figure arrives. Strip figures then fade in (`cardReveal.module.css`, 280ms `ease-out`, opacity only). Charts wipe in left to right (`charts.css`, `CHART_ENTRANCE_MS` 400ms). Number-flow rolls and flashes digits on later changes.

## Part 1: verdict table

Candidates 1a-1f and page enter/exit fail Gate Q1. Core navigation at tens to 100+ per day is "Reject. No animation. Ever." I did not look for a loophole.

| # | Candidate | Q1 Frequency | Q2 Purpose (best honest answer) | Q3 Speed | Q4 Function | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| 1a | Home strip bucket card to group hero card | Core nav, 20-50+/day | Spatial consistency | A morph worth seeing needs 250-400ms on every visit | Information-dense page, numbers are being read | Reject (Q1) |
| 1b | Group page child card to child group hero | Core nav, same | Spatial consistency | Same | Same | Reject (Q1) |
| 1c | Summary-hub card to hub page | Core nav, same (`PortfolioNavEntityCardsStrip.tsx:218`) | Spatial consistency | Same | Same | Reject (Q1) |
| 1d | Accounts table row to account page | Core nav, same. Table rows are list navigation | Spatial consistency | A row to a page header is a big geometry jump; needs more than 300ms to read | Table is a scan-and-click tool | Reject (Q1) |
| 1e | Value-map tile to group page | Tens/day, but tied to a hand-drawn rough.js SVG (`RoughRect`) | Spatial consistency | A tile to a hero card is a size change of 10x or more; slow to read | Tile geometry is data (area = value); moving it for style hinders | Reject (Q1, Q4) |
| 1f | Upcoming-payments row to card/mortgage page | Core nav | Spatial consistency | Row to page header | Row text is the data being read | Reject (Q1) |
| 2 | Content-area fade or fade+rise on route change | 100+/day (every sidebar click) | Preventing a jarring change, but nothing teleports: the destination paints its real frame at once by design | 150ms is the best case and is still a delay on every click | Collides with `Loadable`'s own dim and the figure reveal (two entrances on one container) | Reject (Q1, and choreograph rule 1) |

Why "spatial consistency" does not rescue 1a-1f. Q2 passes (the card did come from somewhere), but Q2 passing is not enough. The skill orders the questions and Q1 is a disqualifier, not a judgment call. The page change here is also not jarring: it already arrives as a complete layout with dimmed figures. The morph would bridge a gap the app deliberately does not have.

A technical note that supports the rejection. With a placeholder destination the morph lands on a dimmed hero whose figures are `visibility: hidden` (`CardFigures` pending) or zeros. The shared element would morph a title pill and an empty frame. Then the figures fade in at 280ms and the charts wipe at 400ms, all after the morph. That is three sequential entrances for one navigation, the queue the choreograph skill warns against.

### Choreography answer (if the user overrides the gate for 1a-1d anyway)

The question was how morph, figure reveal and chart entrance should relate. If it is built despite the gate, apply the choreograph skill like this.

| Element | Role | Starts | Duration | Motion | Relationship |
| --- | --- | --- | --- | --- | --- |
| Card frame + title pill (shared element) | Lead | 0ms | 180ms | `view-transition-name` morph, `cubic-bezier(0.23, 1, 0.32, 1)`; geometry and the pill's colour only | Carry: the container moves, its contents do not |
| Figures (balance, metrics) | Static | none | none | Present at once if the frame was held; if pending, appear with the pill | Drop `cardReveal` for this navigation only |
| Charts | Support | 0ms | existing 400ms wipe | Left unchanged, it runs on its own clock | Together with the morph; it is a different object and it is real data arriving |
| Rest of the page | Static | none | none | No fade | One entrance per container |

- One entrance per container. The morph is the entrance of the hero card. A figure fade on top is a second entrance. Drop the figure reveal on a morphed navigation (set `plain` instead of `reveal` for the first mount after a transition). Keep it on a cold page load, where nothing else bridges the gap.
- Keep the chart wipe. It is data arriving (left to right in time), not decoration of the card, and it is independent of the morph. Start it with the morph (`ChartEntranceGateContext` open at 0ms), never after it. Never gate it on the morph finishing: that is a queue.
- Never both a morph and a page fade (see candidate 2).
- A cap of 180ms is the most a 20-50 times/day action can bear. At that length the morph is barely readable, which is the sign that Q3 fails: the motion only works as a longer one.
- Reduced motion: no morph, no reveal, content appears at once (opacity only if anything).
- This path is not recommended. It is recorded only so that a decision to proceed has values.

## Part 2: accepted opportunities (3 of the 5-7 cap; fewer is the right answer here)

Modal, popover and toast are the only surfaces in the sweep with no motion at all and an occasional frequency. Evidence: `Modal.module.css`, `ConfirmDialog.module.css`, `AnchoredPopover.module.css`, `HoverPopover.module.css`, `layout/MortgageUfReminderToast.module.css` contain no `animation`, `transition` or `@starting-style`.

| # | Location | Today | Purpose | Frequency | Suggested motion |
| --- | --- | --- | --- | --- | --- |
| 1 | `components/ui/Modal.module.css` `.dialog`, `.dialog::backdrop` (`<dialog>` via `showModal()`, `Modal.tsx`; `ConfirmDialog.tsx` shares it) | Dialog and backdrop appear and vanish at once | Preventing a jarring change | Occasional (settings, forms, confirms) | Centered, so no origin. `.dialog[open]` via `@starting-style`: `opacity: 0; transform: scale(0.97)` to settled, `transition: opacity 180ms, transform 180ms, overlay 180ms allow-discrete, display 180ms allow-discrete` with `cubic-bezier(0.23, 1, 0.32, 1)`. `::backdrop`: opacity 0 to 1, 180ms, same curve. Exit 120ms, opacity only (exits are shorter and simpler). Reduced motion: opacity only, 120ms. Never `scale(0)`. |
| 2 | `components/layout/MortgageUfReminderToast.module.css` `.toast` / `.dock` (fixed dock) | Toast appears at once | Spatial consistency + preventing a jarring change | Rare (a reminder) | Enter from the edge it docks to: `translateY(12px)` (or the dock's axis) + `opacity: 0` to settled, `transition: transform 300ms, opacity 300ms`, `cubic-bezier(0.23, 1, 0.32, 1)`. Exit to the same edge in 200ms. CSS transition, so a rapid dismiss retargets. Reduced motion: opacity only. |
| 3 | `components/ui/AnchoredPopover.module.css` `.popover` (the title-nav popover, `AnchoredPopover.tsx:71` already picks its side) | Popover appears at once | Spatial consistency (grows from its trigger) | Occasional (click-opened) | `transform-origin` at the trigger side the component already computes (set it from the placement it picks), `@starting-style { opacity: 0; transform: scale(0.96) }`, `transition: 150ms cubic-bezier(0.23, 1, 0.32, 1)`; exit 100ms opacity. Gate with `@media (hover: hover) and (pointer: fine)` only if the trigger is hover-opened. |

Do not extend row 3 to `HoverPopover` / `useHoverCard`: hovered cards open tens of times a day while scanning a table. If anything, 100ms opacity only, and I would skip it (see rejections).

### Existing multi-element motion the choreograph skill would restructure

| Surface | What moves today | Cast | Finding | Change |
| --- | --- | --- | --- | --- |
| Strip first paint (`cardReveal.module.css`, `chartEntrance.ts`, `Loadable`) | Page dim (.55 to 1) + figure fade (280ms) + chart wipe (400ms) + `chart-frame-in` (400ms, `charts.css:57`) on the same load | Figures = Lead (the user wants the number). Charts = Support. Frame fade = Decoration | Three entrances in the same container and four clocks (200ms, 280ms, 400ms, 400ms), mixed `ease` / `ease-out` | Run together, not in a chain: dim release 200ms and figure fade 200ms on the same start (one `ease-out` family), the wipe stays 400ms (it is data, left to right). Drop `chart-frame-in` where the wipe plays (the frame fade and the wipe are two entrances of one panel). Do not add any stagger across tiles: the home page is high-frequency (rule 2). |
| Home first load, several tiles filling in | Each tile fills when its own query lands | Static | Arrival order is the server's, not designed. That is correct: no stagger, no delay. The user can act on a tile the moment it shows | Leave as is. Only unify the fade to the one curve above. |
| Strip figure reveal + number-flow + flash (`CardFigures`, `AnimatedNumberFlow.module.css`) | Reveal fade on first data; roll plus red/green flash on later changes | Reveal: first data only. Roll + flash: live changes only | Not simultaneous by construction: `reveal` mounts fresh with no roll from 0, and the flash needs a settled render. The rule "no flash during reveal" already holds | Fine. Only check that the flash's 200ms hold + 2s fade is not meant as part of an entrance. Leave. |
| `useCollapsePresence.ts` (upcoming payments) | Row height + margin + padding + opacity collapse, 220ms, in pixels via Web Animations; siblings follow | Leaver = Lead; siblings = Support, together | Already follows the skill: the leaver stops taking space at once (height collapses while it fades, the "popLayout" behaviour), one duration, one animation per row, reduced motion honoured | Keep. Only change: replace the implicit easing with the shared `cubic-bezier(0.23, 1, 0.32, 1)` so it is in the same family as everything above. |
| `rowArrivalAnimation.ts` («Últimos movimientos») | New row: opacity 200ms + 1.5s tint. Rows below: `translate` slide 220ms (desktop) | New row = Lead; rows below = Together (carry) | Fade 200ms and slide 220ms are two clocks for one event; no overlap issue. Narrow screens skip the slide: fine | Make both 200ms so the add and the shift read as one object. Keep the tint as Decoration (it outlives the motion on purpose). |

## Part 3: rejected candidates (up to 5 beyond the six above)

- Page-level fade or rise on route change. Rejected: core navigation, 100+/day; and the destination already paints its real frame at once by design.
- `HoverPopover` / `useHoverCard` open and close. Rejected: tens of times a day (hover while scanning); at most near-imperceptible. Not worth a row.
- Press feedback (`:active { scale(0.97) }`) on all buttons (none exist: grep for `:active` in the CSS finds nothing). Rejected as an app-wide change: dense toolbars and period toggles are pressed tens of times a day on a functional UI; at most `0.98` / 100ms on the few primary buttons. Optional, low leverage.
- Treemap tile hover/enter animation (`ValueTreemap.tsx`). Rejected: Q4. Tile area is data and the hover outline is already hand-drawn; moving geometry for style hinders reading.
- `OpenRows` accordion open (`OpenRows.module.css:114` rotates the chevron only; the body toggles at once). Considered: the skill accepts height + opacity for snapping accordions, but these rows (messages, usage lists) are opened many times in a session while reading. Rejected: Q1 (tens/day) and Q4 (reading). A chevron-only transition already gives the feedback.

## Part 4: verdict

The six shared-element morphs and a page fade are all core navigation and fail Q1 outright. The app is already close to right: the destination paints its real layout immediately, which is the better answer to "navigation feels abrupt" than any morph. The remaining motion budget lives in three unanimated occasional surfaces (modal, toast, anchored popover), with the modal as the highest-leverage one. The one structural change worth making in existing motion is to put the strip's first paint (dim release, figure fade, chart frame fade) on one clock and one curve and to drop the redundant `chart-frame-in` where the wipe runs. If the user wants the morph despite the gate, the Part 1 table gives the cut-down version: the title/pill frame as the only moving element, 180ms, figure reveal dropped on that navigation, the chart wipe untouched and started at 0ms.

Feel checks to do on a recording, not in code: (1) the strip's first paint, scrubbed frame by frame, to see whether the dim release and the figure fade read as one beat; (2) the modal's 180ms enter on the 50th open; (3) the row-arrival fade against its slide.
