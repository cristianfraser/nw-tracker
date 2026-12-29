#!/usr/bin/env python3
"""A Chilean payslip of any design, read by where its words are printed.

`read_columns(path)` returns what the payslip prints and a list of problems; it books nothing and guesses nothing:

- Words become rows and cells by their positions (PyMuPDF). An amount is taken only with the label of its own row.
- The lines are read three ways, one per common design: earnings and deductions side by side; one list under
  headings; one list of labels with an amount column per side. Where rows print several amounts (a quantity, a
  year to date), the first and the last are each tried. The set of lines follows from headings and totals alone: no
  subset is ever searched for one that adds up.
- A way counts only if its lines add up to every total printed and earnings less deductions is the net pay printed.
  Exactly one reading may do so; two that differ are `ambiguous`, none is `sums`.
- The net pay is always a figure the payslip prints beside a net-pay label, never the difference.
- A period, an employer, an AFP that is not printed once and clearly is left out and named in `problems`.

What a sum cannot show (two amounts of one side exchanged, a label beside another's amount) is the caller's to check.

  python payslip_columns.py <file.pdf>...   prints one JSON object, `{"readings": [...]}`, in the files' order
"""
from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import payslip_words as W  # noqa: E402

MAX_PAGES = 12
MAX_WORDS = 5_000  # A page: a full one of small print has some 1.500.
LAYOUT = "columns"


@dataclass(frozen=True)
class Cell:
    x0: float
    x1: float
    y0: float
    y1: float
    text: str

    @property
    def folded(self) -> str:
        return W.fold(self.text)

    @property
    def middle(self) -> float:
        return (self.x0 + self.x1) / 2


Row = List[Cell]


# -- Words, rows and cells ----------------------------------------------------------------------------

RE_GROUPED = {
    ".": re.compile(r"\d{1,3}(?:\.\d{3})+(?:,0+)?"),
    ",": re.compile(r"\d{1,3}(?:,\d{3})+(?:\.0+)?"),
}
RE_PLAIN = re.compile(r"\d+(?:[.,]0{2})?")
RE_SIGNED = re.compile(r"(?P<open>\()?\s*(?P<minus>-)?\s*\$?\s*(?P<minus2>-)?\s*(?P<body>\d[\d.,]*)\s*(?P<minus3>-)?\s*(?P<close>\))?\s*(?:clp|pesos)?", re.IGNORECASE)
# Printed beside an amount and none itself: a percentage, a quantity with its unit or decimals, a time.
RE_ANNOTATION = re.compile(r"\(?[\d.,]+\s*(?:%|uf|utm|dias?|hrs?\.?|horas?)\)?|\d{1,3}[.,]\d{1,2}|\d{1,3}[.,]\d{4}|\d{1,3}:\d{2}|\d+/\d+", re.IGNORECASE)


@dataclass(frozen=True)
class Amount:
    value: int
    grouping: Optional[str]


def amount_of(text: str) -> Optional[Amount]:
    """A printed peso amount: thousands grouped by dots or commas, or plain digits; «-», parentheses negative."""
    m = RE_SIGNED.fullmatch(text.strip())
    if not m or bool(m["open"]) != bool(m["close"]):
        return None
    body = m["body"]
    negative = bool(m["open"] or m["minus"] or m["minus2"] or m["minus3"])
    for sep, pattern in RE_GROUPED.items():
        if pattern.fullmatch(body):
            whole = re.split(r"[.,]0+$", body)[0] if re.search(r"[.,]0{1,2}$", body) else body
            value = int(re.sub(r"[.,]", "", whole))
            return Amount(-value if negative else value, sep)
    if RE_PLAIN.fullmatch(body):
        value = int(re.split(r"[.,]", body)[0])
        return Amount(-value if negative else value, None)
    return None


def _joined(words: Sequence[Cell]) -> Cell:
    return Cell(words[0].x0, words[-1].x1, min(w.y0 for w in words), max(w.y1 for w in words), " ".join(w.text for w in words))


def _printed_once(words: List[Cell]) -> List[Cell]:
    """Bold drawn by printing a word twice, a hair apart, is one word."""
    out: List[Cell] = []
    for w in words:
        near = 0.3 * (w.y1 - w.y0)
        if not any(o.text == w.text and abs(o.x0 - w.x0) < near and abs(o.y0 - w.y0) < near for o in out):
            out.append(w)
    return out


# A gap up to this many letter heights is a space between words, unless the page's own spaces are wider.
SPACE = 0.9
WIDEST_SPACE = 1.1


def _spaces(lines: Sequence[List[Cell]]) -> Dict[int, float]:
    """Per letter height, the widest gap that is a space: some fonts space their words by half a letter or more."""
    gaps: Dict[int, List[float]] = {}
    for line in lines:
        words = sorted(line, key=lambda c: c.x0)
        for a, b in zip(words, words[1:]):
            height = a.y1 - a.y0
            ratio = (b.x0 - a.x1) / height
            if 0 < ratio < WIDEST_SPACE:
                gaps.setdefault(round(height), []).append(ratio)
    return {h: min(WIDEST_SPACE, max(SPACE, 1.5 * sorted(g)[len(g) // 2])) for h, g in gaps.items() if len(g) >= 8}


def _cells_of(words: List[Cell], spaces: Dict[int, float]) -> Row:
    """One row's words as cells: apart by more than a space, or where an amount follows its label."""
    cells: List[List[Cell]] = []
    for w in sorted(words, key=lambda c: c.x0):
        gap = w.x0 - cells[-1][-1].x1 if cells else 0.0
        if cells and gap <= spaces.get(round(w.y1 - w.y0), SPACE) * (w.y1 - w.y0) and not re.fullmatch(r"\$.*", w.text):
            cells[-1].append(w)
        else:
            cells.append([w])
    out: Row = []
    for group in cells:
        # A peso sign alone belongs to the figure after it, however far.
        if out and re.fullmatch(r"[-(]?\s*\$\s*-?", out[-1].text):
            group = [out.pop(), *group]
        out.append(_joined(group))
    return _amounts_apart(out)


def _amounts_apart(cells: Row) -> Row:
    """«Total haberes 1.234.567» in one cell is a label and its amount, unless an amount of its own follows."""
    out: Row = []
    for i, c in enumerate(cells):
        m = re.fullmatch(r"(.*[^\W\d_].*?)(?:[\s:.]+|(?=\$))(-?\(?\$?\s*-?\d{1,3}(?:[.,]\d{3})+(?:[.,]00?)?\)?-?|\$\s*-?\d+)", c.text)
        follows = i + 1 < len(cells) and amount_of(cells[i + 1].text) is not None
        if m and not follows and amount_of(m[2]):
            split = c.x0 + (c.x1 - c.x0) * len(m[1]) / len(c.text)
            out += [replace(c, x1=split, text=m[1]), replace(c, x0=split + 0.01, text=m[2])]
        else:
            out.append(c)
    return out


def _on_its_side(words: Sequence[Any]) -> bool:
    long = [w for w in words if len(w[4]) >= 4]
    return sum(w[3] - w[1] > w[2] - w[0] for w in long) * 2 > len(long)


def document_pages(path: Path) -> List[List[Row]]:
    """Each page's rows, top to bottom, y growing through the pages."""
    import fitz  # type: ignore

    pages: List[List[List[Cell]]] = []
    with fitz.open(path) as doc:
        if doc.page_count > MAX_PAGES:
            raise ValueError(f"{doc.page_count} pages: not a payslip")
        top = 0.0
        for page in doc:
            read = page.get_text("words")
            if len(read) > MAX_WORDS:
                raise ValueError(f"{len(read)} words on a page: not a payslip")
            if page.rotation and _on_its_side(read):
                # A printer's landscape page: drawn on its side and turned back by the page's rotation.
                read = [(*(fitz.Rect(w[:4]) * page.rotation_matrix), w[4]) for w in read]
            words = _printed_once([Cell(w[0], w[2], w[1] + top, w[3] + top, w[4]) for w in read])
            lines: List[List[Cell]] = []
            pages.append(lines)
            line: List[Cell] = []
            for w in sorted(words, key=lambda c: ((c.y0 + c.y1) / 2, c.x0)):
                if line:
                    first = line[0]
                    if abs((w.y0 + w.y1) - (first.y0 + first.y1)) / 2 > 0.45 * min(w.y1 - w.y0, first.y1 - first.y0):
                        lines.append(line)
                        line = []
                line.append(w)
            if line:
                lines.append(line)
            top += page.rect.height + 1000
    spaces = _spaces([line for lines in pages for line in lines])
    return [[_cells_of(line, spaces) for line in lines] for lines in pages]


# -- Values beside or under a label -------------------------------------------------------------------


def _below(rows: Sequence[Row], i: int, cell: Cell) -> Optional[Cell]:
    """The cell printed right under a label, in the next row."""
    if i + 1 >= len(rows) or not rows[i + 1]:
        return None
    under = rows[i + 1]
    if min(c.y0 for c in under) - cell.y1 > 2.5 * (cell.y1 - cell.y0):
        return None
    over = [c for c in under if min(c.x1, cell.x1) > max(c.x0, cell.x0)]
    if len(over) == 1:
        return over[0]
    # Narrow columns: the one centred under it.
    near = sorted(under, key=lambda c: abs(c.middle - cell.middle))
    return near[0] if not over and abs(near[0].middle - cell.middle) < (cell.x1 - cell.x0) else None


def _amount_at(rows: Sequence[Row], i: int, j: int, pick: str = "last") -> Optional[int]:
    """The amount of the label at (i, j): on its row, before any other label, else right under it."""
    beside: List[Amount] = []
    for c in rows[i][j + 1 :]:
        a = amount_of(c.text)
        if a is not None:
            beside.append(a)
        elif not RE_ANNOTATION.fullmatch(c.text) and c.text.strip(" $-–.:") != "":
            break
    if beside:
        return beside[-1 if pick == "last" else 0].value
    if any(c.text.strip(" $-–.:") == "" for c in rows[i][j + 1 : j + 2]):
        return None
    under = _below(rows, i, rows[i][j])
    a = amount_of(under.text) if under else None
    return a.value if a else None


def _text_values(rows: Sequence[Row], labels: re.Pattern) -> List[str]:
    """What is printed for a label: after its colon, in the next cell, or under it."""
    out: List[str] = []
    for i, row in enumerate(rows):
        for j, c in enumerate(row):
            head, colon, tail = c.text.partition(":")
            if colon and tail.strip(" '\"") and labels.fullmatch(W.fold(head)):
                out.append(tail)
                continue
            if not labels.fullmatch(c.folded):
                continue
            nxt = row[j + 1] if j + 1 < len(row) else None
            if nxt and nxt.text.strip(" :'\"") and not nxt.text.rstrip().endswith(":"):
                out.append(nxt.text)
            under = _below(rows, i, c)
            if under:
                out.append(under.text)
    return [re.sub(r"\s+", " ", v).strip(" :'\"") for v in out]


# -- The lines ----------------------------------------------------------------------------------------


@dataclass
class Table:
    layout: str
    lines: List[Dict[str, Any]] = field(default_factory=list)
    # «haber:», «haber:imponible», «descuento:legal»… → the printed figure.
    totals: Dict[str, int] = field(default_factory=dict)
    not_counted: List[Dict[str, Any]] = field(default_factory=list)
    loose: List[str] = field(default_factory=list)
    unread: List[str] = field(default_factory=list)
    groupings: set = field(default_factory=set)
    conflicts: List[str] = field(default_factory=list)


class SideReader:
    """The rows of one column of labels and amounts, from its heading to its total."""

    def __init__(self, table: Table, pick: str, side: Optional[str], section: Optional[str] = None) -> None:
        self.table, self.pick, self.side, self.section = table, pick, side, section
        self.pending: List[Dict[str, Any]] = []
        self.closed: set = set()

    def _total(self, key: str, value: int) -> None:
        if self.table.totals.get(key, value) != value:
            self.table.conflicts.append(key)
        self.table.totals[key] = value

    def heading(self, what: str, value: Optional[int]) -> None:
        side, _, section = what.partition(":")
        self.pending = []
        self.side, self.section = side, section or None
        if value is not None and side in ("haber", "descuento"):
            self._total(what, value)

    def total(self, what: str, value: Optional[int]) -> None:
        side, _, section = what.partition(":")
        if side == "employer":
            self.side = None
            return
        if value is None:
            return
        self._total(what, value)
        if section:
            for line in self.pending:
                if line["side"] == side and line["section"] is None:
                    line["section"] = section
            self.pending = []
            if self.side == side:
                self.section = None
        else:
            self.pending = []
            self.closed.add(side)
            # After the earnings' total come the deductions, with or without a heading.
            self.side = "descuento" if side == "haber" and "descuento" not in self.closed else None
            self.section = None

    def row(self, cells: Row) -> None:
        cells = list(cells)
        # A leading code column.
        while len(cells) > 1 and re.fullmatch(r"[\d.\-]{1,8}", cells[0].text) and re.search(r"[^\W\d_]{2}", cells[1].text):
            cells.pop(0)
        if not cells:
            return
        label = cells[0]
        if amount_of(label.text) is not None or not re.search(r"[^\W\d_]", label.text):
            if self.side in ("haber", "descuento") and amount_of(label.text) is not None and amount_of(label.text).value != 0:
                self.table.unread.append(label.text)
            return
        folded = label.folded
        amounts: List[Amount] = []
        odd: List[str] = []
        for c in cells[1:]:
            a = amount_of(c.text)
            if a is not None:
                amounts.append(a)
            elif re.search(r"\d", c.text) and not RE_ANNOTATION.fullmatch(c.text):
                odd.append(c.text)
        value = (amounts[-1] if self.pick == "last" else amounts[0]).value if amounts else None
        heading, total = W.heading_of(folded), W.total_of(folded)
        if heading and (len(cells) == 1 or amounts):
            return self.heading(heading, value)
        if total:
            return self.total(total, value)
        if W.net_of(folded):
            return
        if self.side == "employer":
            if value:
                self.table.not_counted.append({"label": label.text.strip(), "amount": value, "why": "employer"})
            return
        if self.side not in ("haber", "descuento"):
            return
        why = W.information_of(folded)
        if why or W.capped_base(folded) or W.plain_base(folded):
            if value:
                self.table.not_counted.append({"label": label.text.strip(), "amount": value, "why": why or "information"})
            return
        text = re.sub(r"^[-•*·]\s+", "", label.text)
        text = re.sub(r"[\s:$.…_]*(?:[:$…_]|\.{2,})[\s:$.…_]*$", "", re.sub(r"\s+", " ", text)).strip()
        if odd:
            self.table.unread.append(f"{text}: {' '.join(odd)}")
            return
        if value is None:
            self.table.loose.append(text)
            return
        if value == 0:
            return
        self.table.groupings |= {a.grouping for a in amounts if a.grouping}
        line = {"side": self.side, "section": self.section, "label": text, "amount": value}
        self.table.lines.append(line)
        if self.section is None:
            self.pending.append(line)


def _heading_cells(row: Row) -> List[Tuple[Cell, str]]:
    out = [(c, W.heading_of(c.folded)) for c in row]
    return [(c, h) for c, h in out if h and not h.startswith("information")]


def _header_rows(rows: Sequence[Row]) -> List[Tuple[int, List[Tuple[Cell, str]]]]:
    """The rows that head both sides at once."""
    found = []
    for i, row in enumerate(rows):
        heads = _heading_cells(row)
        sides = [h.partition(":")[0] for _, h in heads]
        if "haber" in sides and "descuento" in sides:
            found.append((i, heads))
    return found


def _is_end(row: Row) -> bool:
    return any(W.net_of(c.folded) == "pay" for c in row)


def side_by_side(rows: Sequence[Row], pick: str) -> Optional[Table]:
    """Earnings in a column of labels and amounts, deductions in another (and the employer's in a third)."""
    headers = _header_rows(rows)
    if not headers:
        return None
    start, heads = headers[0]
    heads = sorted(heads, key=lambda h: h[0].x0)
    if [h.partition(":")[0] for _, h in heads][:2] != ["haber", "descuento"]:
        return None
    table = Table("side_by_side")
    # A column starts where labels start after an amount of the column before it.
    after: List[Tuple[int, float]] = []
    for row in rows[start + 1 :]:
        seen = 0
        prev_amount = False
        for c in row:
            is_amount = amount_of(c.text) is not None or c.text.strip(" $-–") == ""
            if prev_amount and not is_amount and re.search(r"[^\W\d_]", c.text) and not RE_ANNOTATION.fullmatch(c.text):
                seen += 1
                after.append((seen, c.x0))
            prev_amount = is_amount
        if _is_end(row) or any(W.total_of(c.folded) in ("haber:", "descuento:") for c in row):
            break
    bounds: List[float] = []
    for k in range(1, len(heads)):
        left, right = heads[k - 1][0], heads[k][0]
        starts = [x for n, x in after if x > left.x0 and x < right.x1 and (not bounds or x > bounds[-1] + 20)]
        # With no row holding both, the columns part between the two headings.
        bounds.append(min(starts) - 1 if starts else (left.x1 + right.x0) / 2)
    columns = [SideReader(table, pick, *_side_section(h)) for _, h in heads]
    for (c, what), reader in zip(heads, columns):
        j = rows[start].index(c)
        a = _beside(rows[start], j)
        if a is not None:
            reader.heading(what, a)
    edges = [float("-inf"), *bounds, float("inf")]
    for row in rows[start + 1 :]:
        if any(c.x0 < b - 1 and c.x1 > b + 12 and re.search(r"[^\W\d_]", c.text) for c in row for b in bounds) and len(row) == 1:
            # A line of text across the columns: past the table, or a title between.
            if columns[0].closed or all(r.closed for r in columns):
                break
            continue
        for reader, lo, hi in zip(columns, edges, edges[1:]):
            part = [c for c in row if lo <= c.x0 < hi]
            if part:
                _column_row(reader, part)
        if all("haber" in r.closed or "descuento" in r.closed or r.side in (None, "employer") for r in columns):
            break
    return table


def _column_row(reader: SideReader, part: Row) -> None:
    # In its own column a side never turns into the other.
    side = reader.side
    reader.row(part)
    if side == "haber" and reader.side == "descuento" and "haber" in reader.closed:
        reader.side = None


def _side_section(what: str) -> Tuple[str, Optional[str]]:
    side, _, section = what.partition(":")
    return side, section or None


def _beside(row: Row, j: int) -> Optional[int]:
    a = amount_of(row[j + 1].text) if j + 1 < len(row) else None
    return a.value if a else None


def one_list(rows: Sequence[Row], pick: str) -> Optional[Table]:
    """One column of labels and amounts, each side under its heading."""
    start = next((i for i, row in enumerate(rows) if row and (W.heading_of(row[0].folded) or "").startswith("haber") and len(row) <= 3), None)
    if start is None or any(i == start for i, _ in _header_rows(rows)):
        return None
    table = Table("one_list")
    reader = SideReader(table, pick, None)
    for row in rows[start:]:
        reader.row(row)
        if {"haber", "descuento"} <= reader.closed or (_is_end(row) and table.lines):
            break
    return table


def amount_columns(rows: Sequence[Row], pick: str) -> Optional[Table]:
    """One column of labels, and an amount column per side: the heading above an amount says its side."""
    headers = _header_rows(rows)
    if not headers or pick != "last":
        return None
    start, heads = headers[0]
    first = min(c.x0 for c, _ in heads)
    others = [c for c in rows[start] if all(c is not h for h, _ in heads)]
    table = Table("amount_columns")
    readers = {id(c): SideReader(table, "last", *_side_section(h)) for c, h in heads}
    ended = False
    for row in rows[start + 1 :]:
        cells = [c for c in row if c.text.strip(" $-–") != ""]
        while len(cells) > 1 and re.fullmatch(r"[\d.\-]{1,8}", cells[0].text) and re.search(r"[^\W\d_]{2}", cells[1].text):
            cells = cells[1:]
        if not cells:
            continue
        label = cells[0]
        if not re.search(r"[^\W\d_]", label.text) or label.x0 >= first:
            if _is_end(row):
                break
            continue
        by_head: Dict[int, Cell] = {}
        for c in cells[1:]:
            if amount_of(c.text) is None:
                if re.search(r"\d", c.text) and not RE_ANNOTATION.fullmatch(c.text) and c.x0 >= first - 40:
                    table.unread.append(f"{label.text}: {c.text}")
                continue
            head = min([h for h, _ in heads] + others, key=lambda h: min(abs(h.middle - c.middle), abs(h.x1 - c.x1)))
            if id(head) in readers:
                by_head[id(head)] = c
        folded = label.folded
        if W.net_of(folded):
            break
        if W.RE_BOTH_TOTALS.fullmatch(folded) and by_head:
            for c, what in heads:
                if id(c) in by_head:
                    readers[id(c)].total(what, amount_of(by_head[id(c)].text).value)
            ended = True
            continue
        if ended and not W.total_of(folded):
            break
        if by_head:
            for c, _ in heads:
                if id(c) in by_head:
                    readers[id(c)].row([label, by_head[id(c)]])
        elif len(cells) == 1 and not W.heading_of(folded):
            table.loose.append(label.text)
    return table


# -- One reading --------------------------------------------------------------------------------------


def net_pays(rows: Sequence[Row], pick: str) -> Dict[str, List[int]]:
    found: Dict[str, List[int]] = {"pay": [], "reach": []}
    for i, row in enumerate(rows):
        for j, c in enumerate(row):
            what = W.net_of(c.folded)
            value = _amount_at(rows, i, j, pick) if what else None
            if what and value is not None and value not in found[what]:
                found[what].append(value)
    return found


def printed_net(rows: Sequence[Row], pick: str) -> Tuple[Optional[int], bool]:
    """(the net pay, whether several contradict): what is paid wins over what is reached before an advance."""
    found = net_pays(rows, pick)
    for what in ("pay", "reach"):
        if found[what]:
            return (found[what][0], False) if len(found[what]) == 1 else (None, True)
    return None, False


def several_nets(rows: Sequence[Row]) -> bool:
    return all(printed_net(rows, pick)[1] for pick in ("last", "first"))


def _sum(lines: Iterable[Dict[str, Any]]) -> int:
    return sum(l["amount"] for l in lines)


def disagreements(table: Table, net: Optional[int]) -> List[str]:
    """Every printed figure the lines do not add up to."""
    out = [f"{key} printed twice" for key in table.conflicts]
    sides = {s: [l for l in table.lines if l["side"] == s] for s in ("haber", "descuento")}
    for key, printed in table.totals.items():
        side, _, section = key.partition(":")
        parts = _sum(l for l in sides[side] if not section or l["section"] == section)
        # A payslip above the cap may print the capped base as its taxable total.
        if parts != printed and not (key == "haber:imponible" and parts > printed > 0):
            out.append(key)
    if net is None or _sum(sides["haber"]) - _sum(sides["descuento"]) != net:
        out.append("net")
    return out


WAYS = (side_by_side, one_list, amount_columns)


def best_table(rows: Sequence[Row]) -> Tuple[Optional[Table], Optional[int], List[str], List[str]]:
    """(table, net, problems, disagreements): the one way that adds up, else the nearest, with why it does not."""
    tried: List[Tuple[Table, Optional[int], List[str]]] = []
    for pick in ("last", "first"):
        net, several = printed_net(rows, pick)
        for way in WAYS:
            table = way(rows, pick)
            if table and table.lines:
                tried.append((table, None if several else net, disagreements(table, net)))
    if not tried:
        net, several = printed_net(rows, "last")
        return None, net, ["no_lines", *(["several_nets"] if several else [])], []
    agree = [t for t in tried if not t[2] and not t[0].unread]
    distinct = {json.dumps([sorted((l["side"], l["label"], l["amount"]) for l in t.lines), n], ensure_ascii=False) for t, n, _ in agree}
    if len(distinct) == 1:
        table, net, _ = agree[0]
        return table, net, [], []
    if len(distinct) > 1:
        table, net, _ = agree[0]
        return table, net, ["ambiguous"], []
    table, net, off = min(tried, key=lambda t: (len(t[2]) - len(t[0].totals), len(t[0].unread), -len(t[0].lines)))
    problems = [] if net is not None else ["several_nets"] if several_nets(rows) else ["no_net"]
    if table.unread:
        problems.append("unread_amount")
    if [o for o in off if o != "net"] or net is not None and off:
        problems.append("sums")
    return table, net, problems, off


def _taxable_base(rows: Sequence[Row], table: Optional[Table]) -> Tuple[Optional[int], Optional[int]]:
    """(the taxable base printed, the not-taxable total printed), the capped base before the taxable total."""
    found: Dict[str, List[int]] = {"capped": [], "taxable": [], "not": []}
    for i, row in enumerate(rows):
        for j, c in enumerate(row):
            f = c.folded
            what = W.capped_base(f) or W.plain_base(f) or ("not" if W.not_taxable_total(f) else None)
            value = _amount_at(rows, i, j) if what else None
            if what and value is not None and value not in found[what]:
                found[what].append(value)
    base = None
    for what in ("capped", "taxable"):
        if base is None and len(found[what]) == 1:
            base = found[what][0]
    if base is None and table and "haber:imponible" in table.totals:
        base = table.totals["haber:imponible"]
    not_taxable = found["not"][0] if len(found["not"]) == 1 else (table.totals.get("haber:no_imponible") if table else None)
    return base, not_taxable


def fill_sections(table: Table, base: Optional[int], not_taxable: Optional[int]) -> None:
    """Earnings with no section printed: what follows a taxable subtotal is not taxable, and where the taxable (or the
    other) total is printed apart, the earnings part where the ones before add up to it. Otherwise it stays unsaid."""
    earnings = [l for l in table.lines if l["side"] == "haber"]
    unsaid = [l for l in earnings if l["section"] is None]
    if not unsaid:
        return
    if "haber:imponible" in table.totals and any(l["section"] == "imponible" for l in earnings):
        for l in unsaid:
            l["section"] = "no_imponible"
        return
    if len(unsaid) != len(earnings):
        return
    total = _sum(earnings)
    cuts = set()
    for i in range(1, len(earnings) + 1):
        before = _sum(earnings[:i])
        if not_taxable is not None and total - before == not_taxable or (not_taxable is None and base is not None and before == base):
            cuts.add(i)
    if len(cuts) == 1:
        cut = cuts.pop()
        for i, l in enumerate(earnings):
            l["section"] = "imponible" if i < cut else "no_imponible"


# -- Who and when -------------------------------------------------------------------------------------

RE_RUT = re.compile(r"(?<![\d.])0{0,3}(\d{1,3}(?:\.\d{3}){2}|\d{7,9})\s*[-–]\s*([\dkK])(?![\w.])")


def rut_verifier(body: int) -> str:
    total, weight = 0, 2
    for d in reversed(str(body)):
        total += int(d) * weight
        weight = 2 if weight == 7 else weight + 1
    rest = 11 - total % 11
    return "0" if rest == 11 else "K" if rest == 10 else str(rest)


@dataclass(frozen=True)
class PrintedRut:
    rut: str
    body: int
    row: int
    cell: int


def printed_ruts(rows: Sequence[Row]) -> List[PrintedRut]:
    out: List[PrintedRut] = []
    for i, row in enumerate(rows):
        for j, c in enumerate(row):
            for m in RE_RUT.finditer(c.text):
                body = int(m[1].replace(".", ""))
                if body >= 1_000_000 and rut_verifier(body) == m[2].upper():
                    out.append(PrintedRut(f"{body}-{m[2].upper()}", body, i, j))
    return out


COMPANY_FROM = 50_000_000  # Companies' RUTs start there; a person can be an employer too.


def _one(values: Iterable[Any]) -> Optional[Any]:
    distinct = list(dict.fromkeys(values))
    return distinct[0] if len(distinct) == 1 else None


def _clean_name(raw: str) -> Optional[str]:
    name = re.sub(r"\(\s*" + RE_RUT.pattern + r"\s*\)|" + RE_RUT.pattern, "", raw)
    name = re.split(r"\s+(?:rut|r\.u\.t\.?)\b", name, flags=re.IGNORECASE)[0]
    name = re.sub(r"\s+", " ", name).strip(" :,.;'\"-–(")
    f = W.fold(name)
    if len(re.findall(r"[^\W\d_]", name)) < 3 or W.RE_TITLE.search(f) or W.RE_NOT_A_NAME.search(f) or re.fullmatch(r"r\.?u\.?t\.?|direccion.*|fecha.*|mes.*|giro.*", f):
        return None
    if any(p.fullmatch(f) for p in (W.EMPLOYER_LABELS, W.WORKER_LABELS, W.AFP_LABELS, W.HEALTH_LABELS)):
        return None
    return name[:200]


def _row_text(rows: Sequence[Row], i: int) -> str:
    return " ".join(c.folded for c in rows[i]) if 0 <= i < len(rows) else ""


def _labelled(rows: Sequence[Row], r: PrintedRut, labels: re.Pattern) -> bool:
    """Whether a label of `labels` is on the RUT's row or the one above it."""
    return any(labels.fullmatch(W.fold(c.text.partition(":")[0])) for k in (r.row - 1, r.row) if k >= 0 for c in rows[k])


def _employers_rut(rows: Sequence[Row], ruts: Sequence[PrintedRut]) -> Optional[str]:
    """The RUT beside or under the employer's label; else the only company's in the payslip's head, or in a receipt's
    words. An AFP's, a bank's, or whoever made the document's is nobody's employer."""
    named = _one(r.rut for r in ruts if _labelled(rows, r, W.EMPLOYER_RUT_LABELS) and not _labelled(rows, r, W.WORKER_LABELS))
    if named:
        return named
    head = next((i for i, row in enumerate(rows) if any((W.heading_of(c.folded) or "").startswith("haber") for c in row)), len(rows))
    companies = [r for r in ruts if r.body >= COMPANY_FROM and not W.RE_INSTITUTION.search(_row_text(rows, r.row))]
    return _one(r.rut for r in companies if r.row < head) or _one(
        r.rut for r in companies if r.row >= head and W.RE_RECEIVED.search(_row_text(rows, r.row - 1) + " " + _row_text(rows, r.row))
    )


def employer_of(rows: Sequence[Row], ruts: Sequence[PrintedRut]) -> Tuple[Optional[str], Optional[str]]:
    """(name, RUT). A company named by its label has its RUT beside or a little under it: one higher up is another's."""
    rut = _employers_rut(rows, ruts)
    names = [n for n in (_clean_name(v) for v in _text_values(rows, W.EMPLOYER_LABELS)) if n]
    name = names[0] if names and len({W.fold(n) for n in names}) == 1 else None
    if name is not None and rut is not None:
        at = [r.row for r in ruts if r.rut == rut]
        said = [i for i in range(len(rows)) if W.fold(name) in _row_text(rows, i)]
        if said and not any(-1 <= a - i <= 3 for a in at for i in said):
            rut = None
    if name is None and not names and rut is not None:
        at = next(r for r in ruts if r.rut == rut)
        for k in (at.row, at.row - 1, at.row - 2):
            if name is None and k >= 0:
                near = rows[k][:1] if k != at.row else rows[k][: at.cell + 1][:1]
                own = [_clean_name(c.text) for c in near]
                name = next((n for n in own if n and not re.search(r":\s*\S", n)), None)
    if name is None and not names:
        text = " ".join(c.text for row in rows for c in row)
        said = re.findall(r"(?i:he )?(?i:recib[ií](?:do)? de)(?: la empresa)?\s*:?\s*([^,;:$]{3,90}?)(?=\s*(?:,|\(| a mi| la suma| el saldo| la cantidad|;|\$))", text)
        name = _one(filter(None, map(_clean_name, said)))
    return name, rut


def worker_rut_of(rows: Sequence[Row], ruts: Sequence[PrintedRut], employer_rut: Optional[str]) -> Optional[str]:
    """The only person's RUT, or the one the worker's label names; the employer's representative signs too."""
    people = [r for r in ruts if r.body < COMPANY_FROM and r.rut != employer_rut and not W.RE_REPRESENTATIVE.search(_row_text(rows, r.row))]
    return _one(r.rut for r in people) or _one(r.rut for r in people if _labelled(rows, r, W.WORKER_LABELS))


RE_MONTH_YEAR = re.compile(r"(?P<day>\b\d{1,2}\s*(?:de\s+|[-/ ]\s*))?\b(?P<month>" + "|".join(W.MONTHS) + r"|setiembre)\b\s*(?:de[l]?\s+|[-/|,]\s*|\s)?\s*(?:ano\s*:?\s*)?(?P<year>20\d{2})\b")
RE_DATE_RANGE = re.compile(r"\b0?1[-/](\d{1,2})[-/](20\d{2})\s*(?:al?|hasta(?: el)?|[-–])\s*(?:el )?(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\b")
RE_NUMBER_MONTH = re.compile(r"(?<![\d/.-])(?:(0?[1-9]|1[0-2])\s*[-/]\s*(20\d{2})|(20\d{2})\s*[-/]?\s*(0[1-9]|1[0-2]))(?![\d/.-])")
RE_PERIOD_WORD = re.compile(r"\b(?:mes|periodo|remuneracion(?:es)?|liquidacion(?:es)?|sueldos?|correspondiente|desde)\b")
RE_OTHER_DATE = re.compile(r"\b(?:contrato|ingreso|inicio|nacimiento|antiguedad|emision|emitid[oa]|impresion|impreso|vencimiento|termino|version|vigencia|resolucion|firma|incorporacion)\b")


def period_of(rows: Sequence[Row]) -> Optional[str]:
    """The one month the payslip says it pays (YYYY-MM), or None: none, or several. A day's month is not one."""
    said: List[str] = []
    alone: List[str] = []
    for i, row in enumerate(rows):
        line = " ".join(c.folded for c in row)
        above = " ".join(c.folded for c in rows[i - 1]) if i else ""
        for m in RE_DATE_RANGE.finditer(line):
            if (int(m[1]), m[2]) == (int(m[4]), m[5]) and int(m[3]) >= 28:
                said.append(f"{m[2]}-{int(m[1]):02d}")
        for c in row:
            f = c.folded
            if RE_OTHER_DATE.search(f):
                continue
            here = bool(RE_PERIOD_WORD.search(f))
            near = here or bool(RE_PERIOD_WORD.search(line) and not RE_OTHER_DATE.search(line)) or bool(RE_PERIOD_WORD.search(above) and not RE_OTHER_DATE.search(above))
            for m in RE_MONTH_YEAR.finditer(f):
                if m["day"]:
                    continue
                month = 9 if m["month"] == "setiembre" else W.MONTHS.index(m["month"]) + 1
                (said if near else alone).append(f"{m['year']}-{month:02d}")
            if here or re.fullmatch(r"[\d\s/-]+", f):
                for m in RE_NUMBER_MONTH.finditer(f):
                    if near:
                        said.append(f"{m[2]}-{int(m[1]):02d}" if m[2] else f"{m[3]}-{m[4]}")
    if not said:
        # The month and the year in cells of their own.
        month = _one(v for v in map(W.fold, _text_values(rows, re.compile(r"mes(?: de (?:pago|proceso|remuneracion))?"))) if v in W.MONTHS)
        year = _one(v for v in _text_values(rows, re.compile(r"ano")) if re.fullmatch(r"20\d{2}", v))
        if month and year:
            said.append(f"{year}-{W.MONTHS.index(month) + 1:02d}")
    return _one(said) if said else _one(alone)


def _names_in(texts: Iterable[str], names: Sequence[Tuple[str, str]]) -> List[str]:
    return [slug for t in texts for pattern, slug in names if re.search(rf"\b{pattern}\b", W.fold(t))]


def fund_of(rows: Sequence[Row], lines: Sequence[Dict[str, Any]]) -> Optional[str]:
    """The AFP: a name printed for an AFP label, or in the pension line itself («uno», «capital» are words too)."""
    texts = _text_values(rows, W.AFP_LABELS)
    texts += [l["label"] for l in lines if re.search(r"\ba\.?f\.?p\b|pension|prevision", W.fold(l["label"]))]
    texts += [c.text for row in rows for c in row if re.match(r"(?:a\.?f\.?p\.?|prevision)\s*:?\s*\S", c.folded) and len(c.text) < 60]
    return _one(_names_in(texts, W.AFP_NAMES))


def health_of(rows: Sequence[Row], lines: Sequence[Dict[str, Any]]) -> Optional[str]:
    texts = _text_values(rows, W.HEALTH_LABELS) + [l["label"] for l in lines if l["side"] == "descuento"]
    return _one(_names_in(texts, W.HEALTH_NAMES))


def _index_value(rows: Sequence[Row], labels: re.Pattern, low: float, high: float) -> Optional[float]:
    def number(text: str) -> Optional[float]:
        t = re.sub(r"[$\s]", "", text)
        if re.fullmatch(r"\d{1,3}(?:\.\d{3})*,\d{1,2}|\d+,\d{1,2}", t):
            return float(t.replace(".", "").replace(",", "."))
        if re.fullmatch(r"\d{1,3}(?:,\d{3})*\.\d{1,2}|\d+\.\d{1,2}", t):
            return float(t.replace(",", ""))
        if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", t):
            return float(re.sub(r"[.,]", "", t))
        return None

    return _one(v for v in map(number, _text_values(rows, labels)) if v is not None and low <= v <= high)


# -- The whole payslip --------------------------------------------------------------------------------


def is_payslip(rows: Sequence[Row]) -> bool:
    """Whether the document says it is a payslip (or a finiquito) and prints one's columns or its net pay."""
    folded = [c.folded for row in rows for c in row]
    text = " ".join(folded)
    if not (W.RE_TITLE.search(text) or W.RE_SEVERANCE_TITLE.search(text)):
        return False
    sides = {(W.heading_of(f) or W.total_of(f) or "").partition(":")[0] for f in folded}
    return {"haber", "descuento"} <= sides or bool(sides & {"haber", "descuento"}) and any(W.net_of(f) for f in folded)


def _left_apart(rows: Sequence[Row], lines: Sequence[Dict[str, Any]]) -> List[str]:
    """What the sums do not show: an advance taken after the net pay, and amounts that are dollars."""
    out: List[str] = []
    for i, row in enumerate(rows):
        for j, c in enumerate(row):
            if W.RE_ADVANCE.fullmatch(c.folded) and _amount_at(rows, i, j) and not any(W.fold(l["label"]) == c.folded for l in lines):
                out.append(f"{c.text}: {_amount_at(rows, i, j)}")
        if W.RE_DOLLARS.search(_row_text(rows, i)) and not W.RE_RATE.search(_row_text(rows, i)):
            out.append(" ".join(c.text for c in row)[:80])
    return list(dict.fromkeys(out))


def read_rows(rows: Sequence[Row]) -> Dict[str, Any]:
    table, net, problems, off = best_table(rows)
    lines = table.lines if table else []
    base, not_taxable = _taxable_base(rows, table)
    if table:
        fill_sections(table, base, not_taxable)
        if len(table.groupings) > 1:
            problems.append("mixed_numbers")
    unread = (table.unread if table else []) or _left_apart(rows, lines)
    if unread and "unread_amount" not in problems:
        problems.append("unread_amount")
    ruts = printed_ruts(rows)
    employer, employer_rut = employer_of(rows, ruts)
    text = " ".join(c.folded for row in rows[:12] for c in row)
    kind = "severance" if W.RE_SEVERANCE_TITLE.search(text) and not W.RE_TITLE.search(text) else "salary"
    return {
        "layout": LAYOUT,
        "way": table.layout if table else None,
        "kind": kind,
        "is_payslip": is_payslip(rows),
        "period_month": period_of(rows),
        "employer_name": employer,
        "employer_rut": employer_rut,
        "worker_rut": worker_rut_of(rows, ruts, employer_rut),
        "pension_fund": fund_of(rows, lines),
        "health_provider": health_of(rows, lines),
        "taxable_base": base,
        "total_taxable": table.totals.get("haber:imponible") if table else None,
        "total_not_taxable": not_taxable,
        "total_earnings": table.totals.get("haber:") if table else None,
        "total_deductions": table.totals.get("descuento:") if table else None,
        "net_pay": net,
        "uf": _index_value(rows, W.UF_LABELS, 10_000, 200_000),
        "utm": _index_value(rows, W.UTM_LABELS, 20_000, 500_000),
        "lines": [{**l, "position": i} for i, l in enumerate(sorted(lines, key=lambda l: l["side"] != "haber"))],
        "not_counted": table.not_counted if table else [],
        "loose_labels": table.loose if table else [],
        "unread_amounts": unread,
        "problems": list(dict.fromkeys(problems)),
        "disagreements": off,
    }


NO_TEXT_BELOW = 40


def read_columns(path: Path) -> Dict[str, Any]:
    """What a payslip PDF prints. `problems: ["no_text"]` alone for a scan: no image is read."""
    pages = document_pages(path)
    rows = [row for page in pages for row in page]
    if sum(len(c.text) for row in rows for c in row) < NO_TEXT_BELOW:
        return {**read_rows([]), "problems": ["no_text"]}
    whole = [read_rows(page) for page in pages if len(pages) > 1 and is_payslip(page) and any(net_pays(page, "last").values())]
    if len(whole) > 1:
        # A page each: the worker's and the employer's copies of one are one.
        first = whole[0]
        same = lambda r: [r["period_month"], r["employer_name"], r["net_pay"], [(l["side"], l["label"], l["amount"]) for l in r["lines"]]]  # noqa: E731
        return first if all(same(r) == same(first) for r in whole) else {**first, "problems": ["several_payslips", *first["problems"]]}
    return read_rows(rows)


def main(argv: Sequence[str]) -> int:
    print(json.dumps({"readings": [read_columns(Path(a)) for a in argv]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
