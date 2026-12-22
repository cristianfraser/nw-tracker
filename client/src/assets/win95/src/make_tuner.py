"""Writes tuner.html with the mark, letters and nav-line bitmaps embedded."""
import sys, json; from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from lockups import *
from final import DEFAULTS, NW

def bits(im): return [''.join('#' if im.getpixel((x,y))[3] else '.' for x in range(im.width)) for y in range(im.height)]
data = dict(
    palette={k: '#'+v for k,v in PAL.items()},
    mark=(ROOT/'grids'/'v2-bars-32.txt').read_text().split(),
    letters={c: SERIF[c] for c in 'RACKE'},
    nw=NW, defaults=DEFAULTS,
    nav=[bits(sans(t,'ms_sans_serif.woff2')) for t in ['Dashboard','Cash flows','Accounts','Expenses','Real estate','Tax return']])
html = (ROOT/'tuner.template.html').read_text().replace('__DATA__', json.dumps(data, separators=(',',':')))
(ROOT/'tuner.html').write_text(html)
