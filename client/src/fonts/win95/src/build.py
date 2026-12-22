#!/usr/bin/env python3
"""Build the NW Win95 extension fonts from regular.txt and bold.txt (see README.md)."""
import argparse
import copy
import io
import re
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.recordingPen import RecordingPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont, newTable

SRC = Path(__file__).resolve().parent
FONTS = SRC.parent
EM_PX = 11
TIMESTAMP = 3692217600  # 2021-01-01 in the font epoch (1904); fixed so rebuilds are identical
WEIGHTS = {
    "regular": ("ms_sans_serif.woff2", 400, "Regular", ""),
    "bold": ("ms_sans_serif_bold.woff2", 700, "Bold", "_bold"),
}
FAMILIES = {
    "sans": ("NW Win95 Sans Ext", "nw_win95_sans_ext"),
    "figures": ("NW Win95 Figures", "nw_win95_figures"),
}
LICENSE_URL = "http://creativecommons.org/licenses/by-sa/3.0/"


def units(px):
    """lou's grid: pixel k is at round(k * 2048 / 11)."""
    return round(px * 2048 / EM_PX)


def pixels(units_value):
    return round(units_value * EM_PX / 2048)


class Lou:
    """lou's glyphs read back as sets of (x, y) pixels; y counts up from the baseline."""

    def __init__(self, path):
        self.font = TTFont(path)
        self.cmap = self.font.getBestCmap()
        self.glyphs = self.font.getGlyphSet()

    def glyph(self, char):
        name = self.cmap[ord(char)]
        pen = RecordingPen()
        self.glyphs[name].draw(pen)
        contours, current = [], []
        for op, args in pen.value:
            if op in ("moveTo", "lineTo"):
                current.append((pixels(args[0][0]), pixels(args[0][1])))
            elif op in ("closePath", "endPath"):
                contours.append(current)
                current = []
            else:
                raise ValueError(f"{char!r}: unexpected {op} in a pixel outline")
        return raster(contours), pixels(self.font["hmtx"][name][0])


def raster(contours):
    """Pixels inside closed contours, non-zero winding."""
    points = [p for c in contours for p in c]
    if not points:
        return set()
    inside = set()
    for y in range(min(p[1] for p in points), max(p[1] for p in points)):
        for x in range(min(p[0] for p in points), max(p[0] for p in points)):
            winding = 0
            for c in contours:
                for (x1, y1), (x2, y2) in zip(c, c[1:] + c[:1]):
                    if (y1 <= y + 0.5) != (y2 <= y + 0.5):
                        if x1 + (y + 0.5 - y1) * (x2 - x1) / (y2 - y1) > x + 0.5:
                            winding += 1 if y2 > y1 else -1
            if winding:
                inside.add((x, y))
    return inside


def rows_to_pixels(rows, top, dx=0):
    return {(x + dx, top - 1 - i) for i, row in enumerate(rows) for x, c in enumerate(row) if c == "#"}


def parse(path):
    """-> {section: [(command, args, options, rows)]}"""
    sections, current = {}, None
    for number, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if re.fullmatch(r"[#.]+", line):
            current[-1][3].append(line)
            continue
        line = re.sub(r"(^|\s)#(\s.*)?$", "", line).strip()
        if not line:
            continue
        if line.startswith("["):
            current = sections.setdefault(line.strip("[]"), [])
            continue
        command, *rest = line.split()
        if command not in ("glyph", "accent", "compose", "take", "space", "cell"):
            raise ValueError(f"{path.name}:{number}: unknown command {command!r}")
        args = [r for r in rest if "=" not in r]
        options = dict(r.split("=", 1) for r in rest if "=" in r)
        current.append((command, args, options, []))
    return sections


def code_point(text):
    return int(text.removeprefix("U+"), 16)


def resolve(sections, lou, cell_override=None):
    """-> {family: {code point: (pixel set, advance in px)}}"""
    sans, accents = {}, {}
    for command, args, options, rows in sections["sans"]:
        if rows and len({len(r) for r in rows}) != 1:
            raise ValueError(f"{args}: rows of different lengths")
        if command == "accent":
            accents[args[0]] = rows
            continue
        cp = code_point(args[0])
        if cp in sans or cp in lou.cmap and cp != 0x2007:
            raise ValueError(f"U+{cp:04X} is already drawn (here or in lou's font)")
        if command == "glyph":
            sans[cp] = (rows_to_pixels(rows, int(options["top"])), len(rows[0]))
        elif command == "compose":
            ink, advance = lou.glyph(options["base"])
            if "below" in options:
                ink = {p for p in ink if p[1] < int(options["below"])}
            if "squash" in options:  # remove these pixel rows and pull what is above them down
                cut = [int(row) for row in options["squash"].split(",")]
                ink = {(x, y - sum(row < y for row in cut)) for x, y in ink if y not in cut}
            mark = rows_to_pixels(accents[options["accent"]], int(options["top"]), int(options["dx"]))
            if ink & mark:
                raise ValueError(f"U+{cp:04X}: the accent overlaps its base")
            sans[cp] = (ink | mark, advance)
        else:
            raise ValueError(f"{command} is not allowed in [sans]")

    figures, cell = {}, None
    for command, args, options, rows in sections["figures"]:
        if command == "cell":
            cell = int(args[0])
            continue
        cp = code_point(args[0])
        if command == "take":
            ink = sans[cp][0] if cp in sans else lou.glyph(chr(cp))[0]
            ink = {(x + int(options.get("dx", 0)), y) for x, y in ink}
        elif command == "glyph":
            if len(rows[0]) != cell:
                raise ValueError(f"U+{cp:04X}: a figures row is one cell wide")
            ink = rows_to_pixels(rows, int(options["top"]))
        elif command == "space":
            ink = set()
        else:
            raise ValueError(f"{command} is not allowed in [figures]")
        if any(x < 0 or x >= cell for x, _ in ink):
            raise ValueError(f"U+{cp:04X}: ink outside the cell")
        figures[cp] = (ink, cell)

    if cell_override:  # specimen variants only: narrower separators, ink centred
        for cp, width in cell_override.items():
            ink = figures[cp][0]
            if ink:
                left, right = min(x for x, _ in ink), max(x for x, _ in ink)
                dx = (width - (right - left + 1)) // 2 - left
                ink = {(x + dx, y) for x, y in ink}
            figures[cp] = (ink, width)
    return {"sans": sans, "figures": figures}


def contours(ink):
    """The outline of a pixel set: clockwise outers, counter-clockwise holes, no inner edges."""
    edges = set()
    for x, y in ink:
        corners = [(x, y), (x, y + 1), (x + 1, y + 1), (x + 1, y)]
        for a, b in zip(corners, corners[1:] + corners[:1]):
            if (b, a) in edges:
                edges.remove((b, a))
            else:
                edges.add((a, b))
    starts = {}
    for a, b in edges:
        starts.setdefault(a, []).append(b)
    result = []
    while starts:
        start = min(starts)
        path, here, heading = [start], start, None
        while True:
            ends = starts[here]
            if len(ends) > 1 and heading:
                # two pixels touching at a corner: turn right, so each keeps its own contour
                right = (heading[1], -heading[0])
                following = next(e for e in ends if (e[0] - here[0], e[1] - here[1]) == right)
            else:
                following = sorted(ends)[0]
            ends.remove(following)
            if not ends:
                del starts[here]
            heading = (following[0] - here[0], following[1] - here[1])
            here = following
            if here == start and start not in starts:
                break
            path.append(here)
        corners = [
            p for i, p in enumerate(path)
            if not (path[i - 1][0] == p[0] == path[(i + 1) % len(path)][0]
                    or path[i - 1][1] == p[1] == path[(i + 1) % len(path)][1])
        ]
        result.append(corners)
    return result


def draw(ink):
    pen = TTGlyphPen(None)
    for contour in contours(ink):
        pen.moveTo((units(contour[0][0]), units(contour[0][1])))
        for x, y in contour[1:]:
            pen.lineTo((units(x), units(y)))
        pen.closePath()
    return pen.glyph()


def build_font(family, weight, glyphs, lou):
    _, weight_class, style, _ = WEIGHTS[weight]
    order = [".notdef"] + [f"uni{cp:04X}" for cp in sorted(glyphs)]
    drawn = {".notdef": draw(set())}
    metrics = {".notdef": (units(6), 0)}
    for cp in sorted(glyphs):
        ink, advance = glyphs[cp]
        name = f"uni{cp:04X}"
        drawn[name] = draw(ink)
        metrics[name] = (units(advance), units(min(x for x, _ in ink)) if ink else 0)

    builder = FontBuilder(2048, isTTF=True)
    builder.setupGlyphOrder(order)
    builder.setupCharacterMap({cp: f"uni{cp:04X}" for cp in glyphs})
    builder.setupGlyf(drawn)
    builder.setupHorizontalMetrics(metrics)
    hhea = lou.font["hhea"]
    builder.setupHorizontalHeader(ascent=hhea.ascent, descent=hhea.descent, lineGap=hhea.lineGap)
    builder.setupNameTable({
        "copyright": "Base design: MS Sans Serif, copyright lou 2017 (FontStruct). "
                     "Additions copyright the nw-tracker project. CC BY-SA 3.0.",
        "familyName": family,
        "styleName": style,
        "uniqueFontIdentifier": f"{family} {style} 1.0",
        "fullName": f"{family} {style}",
        "version": "Version 1.0",
        "psName": f"{family.replace(' ', '')}-{style}",
        "designer": "lou (base design); nw-tracker project (additions)",
        "description": "A derivative of lou's MS Sans Serif (fontstruct.com/fontstructions/show/1384746) "
                       "and MS Sans Serif Bold (.../1384862): glyphs added or fitted by the nw-tracker project.",
        "licenseDescription": "Creative Commons Attribution-ShareAlike 3.0",
        "licenseInfoURL": LICENSE_URL,
    })
    builder.setupPost(keepGlyphNames=False)
    font = builder.font
    os2 = copy.deepcopy(lou.font["OS/2"])
    os2.usWeightClass = weight_class
    os2.fsType = 0
    os2.achVendID = "NONE"
    os2.xAvgCharWidth = round(sum(m[0] for m in metrics.values()) / len(metrics))
    os2.usFirstCharIndex = min(glyphs)
    os2.usLastCharIndex = max(glyphs)
    os2.recalcUnicodeRanges(font)
    font["OS/2"] = os2
    gasp = newTable("gasp")
    gasp.version = lou.font["gasp"].version
    gasp.gaspRange = dict(lou.font["gasp"].gaspRange)
    font["gasp"] = gasp
    font["head"].created = font["head"].modified = TIMESTAMP
    font.recalcTimestamp = False

    buffer = io.BytesIO()
    font.flavor = "woff2"
    font.save(buffer)
    data = buffer.getvalue()

    # round trip: every built outline must paint exactly the source pixels
    built = Lou(io.BytesIO(data))
    for cp, (ink, advance) in glyphs.items():
        got, got_advance = built.glyph(chr(cp))
        if got != ink or got_advance != advance:
            raise AssertionError(f"{family} {style} U+{cp:04X}: outline differs from the source")
    return data


def unicode_range(code_points):
    spans = []
    for cp in sorted(code_points):
        if spans and cp == spans[-1][1] + 1:
            spans[-1][1] = cp
        else:
            spans.append([cp, cp])
    return ", ".join(f"U+{a:04X}" if a == b else f"U+{a:04X}-{b:04X}" for a, b in spans)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--print-ranges", action="store_true", help="print the unicode-range lists for fonts.css")
    options = parser.parse_args()
    for weight, (lou_file, _, _, suffix) in WEIGHTS.items():
        lou = Lou(FONTS / lou_file)
        resolved = resolve(parse(SRC / f"{weight}.txt"), lou)
        for key, (family, stem) in FAMILIES.items():
            out = FONTS / f"{stem}{suffix}.woff2"
            data = build_font(family, weight, resolved[key], lou)
            out.write_bytes(data)
            print(f"{out.name}: {len(resolved[key])} glyphs, {len(data)} bytes")
            if options.print_ranges:
                print(f"  {unicode_range(resolved[key])}")
        if options.print_ranges:
            own = set(lou.cmap) - set(resolved["sans"])
            print(f"lou {weight}: {unicode_range(c for c in own if c >= 0x20)}")


if __name__ == "__main__":
    main()
