"""Wordmarks, lockups and contact sheets."""
import sys; from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from render import *
from fontTools.ttLib import TTFont
from fontTools.pens.recordingPen import RecordingPen
FONTS = Path(__file__).resolve().parents[3] / 'fonts' / 'win95'
BLACK = (0,0,0,255); FACE = (192,192,192,255)

def serif():
    out = {}
    for block in (ROOT/'serif.txt').read_text().split('\n\n'):
        lines = [l for l in block.split('\n') if l and not l.startswith('# ')]
        name, h = lines[0].split(); body = lines[1:]
        if len(body) != int(h) or len({len(l) for l in body}) != 1: raise ValueError(f'glyph {name}: bad size')
        out[name] = body
    return out
SERIF = serif()

def word(text):
    """one line of the serif small caps, baseline aligned, 1 px between letters, 5 px word space"""
    w = sum(5 if c==' ' else len(SERIF[c][0])+1 for c in text) - 1
    im = Image.new('RGBA', (w, 11)); x = 0
    for c in text:
        if c == ' ': x += 5; continue
        g = SERIF[c]
        for j,row in enumerate(g):
            for i,p in enumerate(row):
                if p == '#': im.putpixel((x+i, 11-len(g)+j), BLACK)
        x += len(g[0])+1
    return im

def sans(text, file='ms_sans_serif_bold.woff2'):
    """the bundled pixel font, filled from its rectilinear outlines at pixel centres (no anti-aliasing)"""
    font = TTFont(FONTS/file); upem = font['head'].unitsPerEm; k = upem/11
    cmap = font.getBestCmap(); gs = font.getGlyphSet(); ink = set(); pen_x = 0
    for ch in text:
        g = gs[cmap[ord(ch)]]; pen = RecordingPen(); g.draw(pen)
        contours, cur = [], []
        for op,args in pen.value:
            if op in ('moveTo','lineTo'): cur.append((args[0][0]/k, args[0][1]/k))
            elif op in ('closePath','endPath'): contours.append(cur); cur = []
            else: raise ValueError(f'curve in {ch!r}')
        adv = round(g.width/k)
        for px in range(-2, adv+3):
            for py in range(-3, 12):
                cx, cy, wind = px+.5, py+.5, 0
                for c in contours:
                    for (x1,y1),(x2,y2) in zip(c, c[1:]+c[:1]):
                        if (y1>cy) != (y2>cy) and cx < x1+(cy-y1)*(x2-x1)/(y2-y1): wind += 1 if y2>y1 else -1
                if wind: ink.add((pen_x+px, py))
        pen_x += adv
    x0 = min(x for x,_ in ink); y0 = min(y for _,y in ink); y1 = max(y for _,y in ink)
    im = Image.new('RGBA', (max(x for x,_ in ink)-x0+1, y1-y0+1))
    for x,y in ink: im.putpixel((x-x0, y1-y), BLACK)
    return im

def trim(im): return im.crop(im.getbbox())
def horizontal(mark, text):
    m = trim(mark); h = max(m.height, text.height)
    out = Image.new('RGBA', (m.width+5+text.width, h))
    out.alpha_composite(m, (0,(h-m.height)//2)); out.alpha_composite(text, (m.width+5,(h-text.height)//2))
    return out
def stacked(mark, lines, gap=4):
    m = trim(mark); w = max([m.width]+[t.width for t in lines])
    out = Image.new('RGBA', (w, m.height+gap+sum(t.height for t in lines)+3*(len(lines)-1)))
    out.alpha_composite(m, ((w-m.width)//2, 0)); y = m.height+gap
    for t in lines: out.alpha_composite(t, ((w-t.width)//2, y)); y += t.height+3
    return out

def label(sheet, text, x, y): sheet.alpha_composite(sans(text, 'ms_sans_serif.woff2'), (x,y))

def sidebar(lock):
    nav = ['Dashboard','Cash flows','Accounts','Expenses','Real estate','Tax return']
    top = lock.height+16
    im = Image.new('RGBA', (170, top+8+len(nav)*18), FACE)
    im.alpha_composite(lock, ((170-lock.width)//2 if lock.height>40 else 6, 8))
    for x in range(4,166): im.putpixel((x,top),(128,128,128,255)); im.putpixel((x,top+1),(255,255,255,255))
    for i,t in enumerate(nav): label(im, t, 12, top+10+i*18)
    for y in range(im.height): im.putpixel((169,y),(128,128,128,255))
    return im

def main():
    BEST = ['v1-extruded','v2-bars','v5-coin']
    LOCK = {}
    for n in BEST:
        LOCK[n] = {'horizontal': horizontal(icon(n,32), word('NW TRACKER')),
                   'stacked': stacked(icon(n,48), [word('NW'), word('TRACKER')])}
    LOCK['v1-extruded']['horizontal-sans'] = horizontal(icon('v1-extruded',32), sans('NW Tracker'))
    LOCK['v1-extruded']['stacked-sans'] = stacked(icon('v1-extruded',48), [sans('NW'), sans('Tracker')])
    for n,d in LOCK.items():
        for kind,im in d.items():
            if kind.startswith('horizontal') and (im.width > 162 or im.height > 40): raise ValueError(f'{n} {kind} {im.size}')
            if kind.startswith('stacked') and not 60 <= im.height <= 96: raise ValueError(f'{n} {kind} {im.size}')
            export(im, f'lockup-{n}-{kind}', (1,2,4))
            print(n, kind, im.size)
    for kind,t in (('serif', word('NW TRACKER')), ('sans', sans('NW Tracker'))):
        if any(c not in ((0,(0,0,0,0)),) and c[1] not in (BLACK,(0,0,0,0)) for c in t.getcolors()): raise ValueError(kind)


    # icons: every variant at 16/32/48, 1x and 4x
    names = NAMES
    for n in names:
        for s in (16,32,48): export(icon(n,s), f'{n}-{s}', (1,4,8))
    sh = Image.new('RGBA', (900, 20+len(names)*206), FACE)
    for i,n in enumerate(names):
        y = 10+i*206; label(sh, n, 10, y)
        label(sh, '1x', 10, y+22); x = 40
        for s in (16,32,48): sh.alpha_composite(icon(n,s), (x, y+20+(48-s))); x += s+16
        label(sh, '4x', 250, y+2); x = 270
        for s in (16,32,48): sh.alpha_composite(up(icon(n,s),4), (x, y+4+(48-s)*4)); label(sh, f'{s} px', x, y+198); x += s*4+40
    sh.save(ROOT/'sheet-icons.png')

    rowsets = [(n,k) for n in BEST for k in ('horizontal','stacked')] + [('v1-extruded','horizontal-sans'),('v1-extruded','stacked-sans')]
    heights = [max(2*LOCK[n][k].height, 2*sidebar(LOCK[n][k]).height)+40 for n,k in rowsets]
    sh = Image.new('RGBA', (1000, sum(heights)+10), FACE); y = 10
    for (n,k),h in zip(rowsets,heights):
        im = LOCK[n][k]; label(sh, f'{n} - {k} - {im.width}x{im.height}   (1x, 2x, sidebar 170 px shown at 2x)', 10, y)
        sh.alpha_composite(im, (10,y+24)); sh.alpha_composite(up(im,2), (220,y+24))
        sh.alpha_composite(up(sidebar(im),2), (630,y+18)); y += h
    sh.save(ROOT/'sheet-lockups.png')

if __name__ == '__main__': main()
