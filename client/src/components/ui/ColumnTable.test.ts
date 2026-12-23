import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ColumnTable, type TableColumn } from "./ColumnTable";
import { Table } from "./Table";

type Row = { id: number; name: string; amount: number };
const columns: TableColumn<Row>[] = [
  { key: "name", header: "Name", cell: (r) => r.name, title: true },
  { key: "amount", header: "Amount", className: "mono", cell: (r) => String(r.amount) },
  { key: "note", header: "Note", cell: () => "desk", desktopOnly: true },
];

describe("ColumnTable", () => {
  it("draws the desktop row and the mobile card from one column list", () => {
    const html = renderToStaticMarkup(
      createElement(ColumnTable<Row>, { cardsBelow: "40rem", rows: [{ id: 1, name: "Alpha", amount: 42 }], columns, rowKey: (r) => r.id })
    );
    expect(html).toContain('<td class="desktop-only mono">42</td>');
    expect(html).toContain('table-mobile-card__title">Alpha</div>');
    expect(html).toContain('table-mobile-card__label">Amount</span>');
    // A desktop-only column is left off the card.
    expect(html).not.toContain('table-mobile-card__label">Note</span>');
  });

  it("draws a table's own card in place of the title + label/value card", () => {
    const html = renderToStaticMarkup(
      createElement(ColumnTable<Row>, {
        cardsBelow: "40rem",
        rows: [{ id: 1, name: "Alpha", amount: 42 }],
        columns: columns.map(({ title: _title, ...c }) => c),
        rowKey: (r) => r.id,
        card: (r) => `${r.name}=${r.amount}`,
        rowExpansion: () => "detail",
      })
    );
    expect(html).toContain('<td class="mobile-only">Alpha=42<div data-row-detail="">detail</div></td>');
    expect(html).not.toContain("table-mobile-card");
    // The desktop row is still the column list, with the detail in a row of its own.
    expect(html).toContain('<td class="desktop-only mono">42</td>');
    expect(html).toContain('<tr class="desktop-only" data-row-detail=""><td colSpan="3">detail</td></tr>');
  });

  it("shows the empty label as one row", () => {
    const html = renderToStaticMarkup(
      createElement(ColumnTable<Row>, { cardsBelow: "40rem", rows: [], columns, rowKey: (r) => r.id, emptyLabel: "Nothing" })
    );
    expect(html).toContain('<td colSpan="4" class="muted">Nothing</td>');
  });

  it("groups card cells by section, takes a card-only value, leaves out null cells, or draws them flat", () => {
    const cols: TableColumn<Row>[] = [
      { key: "name", header: "Name", cell: (r) => r.name, title: true },
      { key: "a", header: "A", cell: () => "desk-a", card: () => "card-a" },
      { key: "b", header: "B", cell: () => "b", section: 1 },
      { key: "c", header: "C", cell: () => "c", card: () => null },
    ];
    const rows = [{ id: 1, name: "Alpha", amount: 1 }];
    const html = renderToStaticMarkup(createElement(ColumnTable<Row>, { cardsBelow: "40rem", rows, columns: cols, rowKey: (r) => r.id }));
    expect(html.match(/table-mobile-card__section/g)).toHaveLength(2);
    expect(html).toContain("card-a");
    expect(html).toContain('<td class="desktop-only">desk-a</td>');
    expect(html).not.toContain('table-mobile-card__label">C</span>');
    const flat = renderToStaticMarkup(
      createElement(ColumnTable<Row>, { cardsBelow: "40rem", rows, columns: cols, rowKey: (r) => r.id, cardLayout: "flat" })
    );
    expect(flat).not.toContain("table-mobile-card__section");
  });

  it("wraps a card value in its classes, passes header attributes and keys rows by index", () => {
    const cols: TableColumn<Row>[] = [
      { key: "name", header: "Name", cell: (r) => r.name, title: true },
      {
        key: "amount",
        header: "Amount",
        headerProps: { title: "hint" },
        className: "mono muted",
        cardClassName: "mono",
        cell: (r) => String(r.amount),
      },
    ];
    const rows = [
      { id: 1, name: "Alpha", amount: 1 },
      { id: 1, name: "Alpha", amount: 2 },
    ];
    const html = renderToStaticMarkup(
      createElement(ColumnTable<Row>, { cardsBelow: "40rem", rows, columns: cols, rowKey: (r, i) => `${r.id}-${i}` })
    );
    expect(html).toContain('<th title="hint" class="desktop-only">Amount</th>');
    expect(html).toContain('<td class="desktop-only mono muted">2</td>');
    expect(html).toContain('table-mobile-card__value"><span class="mono">2</span></span>');
  });

  it("draws an open row's detail under the desktop row and inside the card", () => {
    const rows = [
      { id: 1, name: "Alpha", amount: 1 },
      { id: 2, name: "Beta", amount: 2 },
    ];
    const html = renderToStaticMarkup(
      createElement(ColumnTable<Row>, {
        cardsBelow: "40rem",
        rows,
        columns,
        rowKey: (r) => r.id,
        rowExpansion: (r) => (r.id === 2 ? "detail" : null),
      })
    );
    expect(html.match(/<tr class="desktop-only" data-row-detail=""><td colSpan="3">detail<\/td><\/tr>/g)).toHaveLength(1);
    expect(html.match(/<div data-row-detail="">detail<\/div><\/div><\/td>/g)).toHaveLength(1);
  });

  it("states its cards breakpoint on the wrap the container query reads", () => {
    const html = renderToStaticMarkup(
      createElement(ColumnTable<Row>, { cardsBelow: "40rem", rows: [], columns, rowKey: (r) => r.id })
    );
    expect(html).toContain('<div class="table-wrap table-wrap--fit" style="--cards-below:40rem;--cards-cols:3">');
  });

  it("refuses a parallel table without a breakpoint", () => {
    expect(() =>
      renderToStaticMarkup(
        createElement(Table, { header: null, children: null, tableClassName: "table--parallel-mobile" })
      )
    ).toThrow(/needs cardsBelow/);
  });
});
