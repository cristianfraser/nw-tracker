#!/usr/bin/env python3
"""Cut Noto Sans Mono's won sign into a one-glyph woff2 sized to JetBrains Mono's digits.

Usage (fontTools and brotli installed, e.g. in a throwaway venv):
  python build-won-font.py 'NotoSansMono[wdth,wght].ttf' client/src/fonts/noto-sans-mono-won-wght.woff2

The source is the variable Noto Sans Mono from github.com/notofonts/notofonts.github.io
(fonts/NotoSansMono/googlefonts/variable-ttf). Keeps the weight axis, pins width at 100,
and resizes the em so the glyph is 730/1000 em tall and 600/1000 em wide, as JetBrains
Mono's digits are; client/src/styles/fonts.css loads it for U+20A9.
"""
import sys
from fontTools.ttLib import TTFont
from fontTools import subset
from fontTools.varLib import instancer
from fontTools.pens.boundsPen import BoundsPen

src, out = sys.argv[1], sys.argv[2]
JB_DIGIT, JB_ADVANCE = 730, 600  # JetBrains Mono, units of its 1000-unit em

f = TTFont(src)
opts = subset.Options()
opts.layout_features = []
opts.name_IDs = ["*"]
opts.notdef_outline = True
opts.hinting = False
opts.desubroutinize = True
sub = subset.Subsetter(opts)
sub.populate(unicodes=[0x20A9])
sub.subset(f)
f = instancer.instantiateVariableFont(f, {"wdth": 100})

won = f.getBestCmap()[0x20A9]
gs = f.getGlyphSet()
p = BoundsPen(gs); gs[won].draw(p)
height = p.bounds[3]
upem = round(1000 * height / JB_DIGIT)          # the glyph renders JB_DIGIT/1000 em tall
advance = round(JB_ADVANCE * upem / 1000)       # one JetBrains Mono cell
shift = round(advance / 2 - f["hmtx"][won][0] / 2)
g = f["glyf"][won]
if g.isComposite():
    raise SystemExit("composite won glyph")
g.coordinates.translate((shift, 0))
g.recalcBounds(f["glyf"])
f["hmtx"][won] = (advance, g.xMin)
f["head"].unitsPerEm = upem
if "HVAR" in f:
    del f["HVAR"]
for rec in f["name"].names:
    if rec.nameID in (1, 4, 16):
        rec.string = "NW Won Sign"
    elif rec.nameID == 6:
        rec.string = "NWWonSign"
f.flavor = "woff2"
f.save(out)
print("upem", upem, "advance", advance, "shift", shift, "height", height, "bounds", (g.xMin, g.yMin, g.xMax, g.yMax))
