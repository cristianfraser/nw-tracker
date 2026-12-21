# Brief: «Últimos movimientos» row + expanded panel mockups

You are making ONE static HTML mockup of one design direction. Six agents each do a different
direction; the user compares them side by side, so follow the shared parts exactly.

## Output

- Write exactly one file: `docs/mockups/latest-movements/<your file name>.html` (name given in your task).
- Self-contained static HTML: `<link rel="stylesheet" href="base.css">` plus your own `<style>`.
  Inline SVG for icons (no icon fonts, no CDN scripts, no frameworks). A few lines of vanilla JS
  are fine for opening/closing a row.
- Do not edit any other file, do not touch `base.css`, do not run git, do not start servers,
  do not run tests. Read-only on the rest of the repo.
- When done, reply with: the file path, a 3-line description of what you drew, and whether your
  direction is a change to the shared row (it then applies to every expense list in the app) or a
  dashboard-only wrapper.

## What the thing is

The home dashboard tile «Últimos movimientos»: a feed of the newest movements (card purchases,
checking debits, income credits, refunds, card payments, transfers). It is a row list, not a
table. Code, for reference only:
- `client/src/components/dashboard/LatestMovementsTable.tsx`
- `client/src/components/credit-card/CreditCardExpenseLinesTable.tsx` and its `.module.css`
- rules: `.claude/rules/client-ui.md` («UI tables — desktop/mobile sync»: read «Expense line
  lists», «The flows list», «Rows that open in place»)
- neighbours to imitate: `client/src/components/ui/OpenRows.tsx`, `client/src/components/flows/FlowRows.tsx`

`base.css` already carries the app's real tokens and the row's current grid (`.row`, `.origin`,
`.date`, `.pills`, `.vendor`, `.amountCell`, `.panel`, `.pill`, `.btn`, `.input`, `.tile--*`).
Keep, restyle or replace the row grid as your direction needs.

## The problem to solve

Today income and expenses both print as plain positive amounts (only a pill tells them apart),
while refunds, credit notes and annulments print negative in parentheses, «($84.800)». The user
wants:

1. Every amount shown as an absolute value. No parentheses, no minus.
2. Money coming in reads differently from money going out.
3. Card payments and transfers between own accounts are neither: neutral.
4. A better expanded row (the ⋯ panel), which today is a loose stack of controls.

## Hard constraints (decisions already taken in the app's redesign)

- Dark theme only, tokens from `base.css` used literally. Numbers in `.mono`, tabular, right-aligned.
- One rendering at every width: no separate mobile card, no horizontal scroll. Pills may wrap
  under the merchant when narrow. Show the same list in `.tile.tile--wide` and `.tile.tile--phone`
  (and `.tile--rail` if it helps) inside `.mock-stage`, each with a `.mock-frame-label`.
- Colour means gain/loss only. Expenses are never red. `--positive` may mark money in, quietly;
  `--negative` only for destructive actions and the «needs action» badge.
- Colour is never the only signal: pair it with a `+`, an arrow, or a label.
- Dates ISO `YYYY-MM-DD`. Amount in its own currency first, the display-unit value secondary
  beside it: `US$7,99 ($7.530)`. Under 450px container width only the display-unit value shows.
  Chilean number format: `.` thousands, `,` decimals; pesos have no decimals.
- Refunds, credit notes and annulments are money in but not income: give them their own state
  (a «Reembolso» tag or similar), distinguishable from income.
- The ⋯ button keeps a small red badge when a row waits on the user (row 3 below).
- Copy is i18n (Spanish and English): write the UI labels in Spanish, leave room for longer English.
- The repo is public: only the synthetic rows below. No real merchants, people, amounts or card digits.
- The server will send a `direction` (`in` / `out` / `neutral`) and the absolute amount per row;
  the client does not derive them. You may note it in a small caption.

## Page scaffold

```html
<h1 class="mock-title">D · Two amount columns</h1>
<p class="mock-idea">One or two sentences: the idea and its main trade-off.</p>
<div class="mock-stage">
  <div><p class="mock-frame-label">Lista ancha (≈700 px)</p><div class="tile tile--wide"><h2>Últimos movimientos</h2>…rows…</div></div>
  <div><p class="mock-frame-label">Teléfono (≈345 px)</p><div class="tile tile--phone"><h2>Últimos movimientos</h2>…rows…</div></div>
</div>
```

Below the stage add a short «Notas» list (3–5 bullets, `.muted`, small): what changes in the shared
row, what is dashboard-only, open questions.

## Rows to draw (all ten, in this order, in every frame)

| # | Date | Origin | Name | Pills | Amount | Direction |
|---|---|---|---|---|---|---|
| 1 | 2026-11-27 | card | Supermercado Los Robles | Supermercado (#15803d) | $48.990 | out |
| 2 | 2026-11-27 | checking | Transf. de Constructora Andina SpA | Sueldo (#0e7490) | $2.350.000 | in, income |
| 3 | 2026-11-26 | card | Reembolso de Tienda Aurora | Compras (#7c3aed) | $84.800 | in, refund; waits on the user (⋯ red badge) |
| 4 | 2026-11-25 | card | Musicbox | Suscripciones (#be185d) | US$7,99 ($7.530) | out |
| 5 | 2026-11-24 | checking | Pago Santander ·0000 · desde Cuenta corriente | Pago de tarjeta (#475569) | $612.300 | neutral |
| 6 | 2026-11-23 | checking | Transf. a Cuenta de ahorro | No cuenta (#475569) | $300.000 | neutral |
| 7 | 2026-11-22 | card | Electro Sur | Hogar (#b45309) + big group Mudanza (#1d4ed8) | $540.000, superscript «6 cuotas» | out |
| 8 | 2026-11-22 | card | Librería Pampa (annulment) | Anulación (#6b7280) | $19.990 | in, annulment |
| 9 | 2026-11-20 | card | Librería Pampa | Anulada 2026-11-22 (#6b7280) + Libros (#4d7c0f) | $19.990 | out, annulled |
| 10 | 2026-11-19 | checking | Transf. de Northwind LLC | Sueldo (#0e7490) | US$1.200,00 ($1.129.000) | in, income |

Origin icon: a small card glyph or a bank glyph, dim.

## Expanded rows to draw

Show two rows open (in the wide frame at least; in the phone frame too if your panel changes shape):

**Row 1, a purchase.** Its panel today holds, stacked with no structure:
- note input (placeholder «Agregar nota»)
- big-group picker («Grupo» + an «+ Agregar» pill)
- «Pasar a cuotas»: a count input + confirm
- «Dividir en partes» button
- «Marcar anulada»: a date input + confirm
- «Eliminar línea» (destructive)
- read-only facts you may surface: card «Santander ·0000», bank text «SUPERM LOS ROBLES STGO»,
  arrived «2026-11-27 21:14», «Cuenta en gastos: sí»

**Row 3, the refund waiting on the user.** Adds a suggestion: «Reembolso de Tienda Aurora,
2026-11-18, $84.800» with «Confirmar» and «Otra compra…»; plus the note input and delete.
