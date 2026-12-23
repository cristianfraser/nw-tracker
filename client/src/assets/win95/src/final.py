"""The win95 brand mark (v2-bars) and its lockups with "NWTRACKER", the T roofing the small caps: PNGs and favicon."""
from render import *
from nw import grids
BLACK = (0,0,0,255)

def serif():
    out = {}
    for block in (ROOT/'serif.txt').read_text().split('\n\n'):
        lines = [l for l in block.split('\n') if l and not l.startswith('# ')]
        name, h = lines[0].split(); body = lines[1:]
        if len(body) != int(h) or len({len(l) for l in body}) != 1: raise ValueError(f'glyph {name}: bad size')
        out[name] = body
    return out
SERIF = serif()

def trim(im): return im.crop(im.getbbox())
def stacked(mark, lines, gap=4):
    m = trim(mark); w = max([m.width]+[t.width for t in lines])
    out = Image.new('RGBA', (w, m.height+gap+sum(t.height for t in lines)+3*(len(lines)-1)))
    out.alpha_composite(m, ((w-m.width)//2, 0)); y = m.height+gap
    for t in lines: out.alpha_composite(t, ((w-t.width)//2, y)); y += t.height+3
    return out


# the owner's values
DEFAULTS = dict(tLeftEar=4, tRGap=2, tRightEar=1, nwUp=0, nwDown=1, earPushesW=True,
                nLegBottom=-1, nLegTop=0, nLegLeft=0, nLegRight=1,
                tNotchLeft=False, tNotchRight=True)
NW = grids()

def wordmark(v):
    """returns the image and the row of its cap line (the roof)"""
    up_, down = v['nwUp'], v['nwDown']; ink = set()
    def letter(rows, x, y):
        ink.update((x+i, y+j) for j,r in enumerate(rows) for i,c in enumerate(r) if c == '#')
        return x + len(rows[0])
    g = NW[11+up_+down]
    rows, first = g['N'][','.join(str(v[k]) for k in ('nLegBottom','nLegTop','nLegLeft','nLegRight'))]
    x = letter(rows, 0, first - up_) + 1
    x = letter(g['W'], x, -up_)
    stem = x - 1 + 2 + (v['tLeftEar'] if v['earPushesW'] else 3)   # left column of the T's 2 px stem
    ink |= {(stem+i, y) for i in (0,1) for y in range(10)} | {(stem+i, 10) for i in range(-1,3)}
    r = stem + 2 + v['tRGap']
    for c in 'RACKER': r = letter(SERIF[c], r, 11-len(SERIF[c])) + 1
    start, end = stem - v['tLeftEar'], max(r - 2 + v['tRightEar'], stem + 4)
    ink |= {(i,0) for i in range(start, end+1)} | {(end,1), (end,2)}
    if v['tLeftEar'] >= 2: ink |= {(start,1), (start,2)}
    # notched: no corner pixel where the bar meets its tick
    if v['tNotchRight']: ink.discard((end,0))
    if v['tNotchLeft'] and v['tLeftEar'] >= 2: ink.discard((start,0))
    top, bottom = min(y for _,y in ink), max(y for _,y in ink)
    im = Image.new('RGBA', (max(x for x,_ in ink)+1, bottom-top+1))
    for x,y in ink: im.putpixel((x, y-top), BLACK)
    return im, -top

def lockup(v):
    """mark left; the cap line stays where an 11 px wordmark would centre it"""
    mark = trim(icon('v2-bars',32)); text, cap = wordmark(v)
    h = max(mark.height, text.height)
    out = Image.new('RGBA', (mark.width+5+text.width, h))
    out.alpha_composite(mark, (0,(h-mark.height)//2))
    out.alpha_composite(text, (mark.width+5, (h-11)//2 - cap))
    return out

def main():
    hor = lockup(DEFAULTS)
    stk = stacked(icon('v2-bars',48), [wordmark(DEFAULTS)[0]])
    if hor.width > 170: raise ValueError(hor.size)
    export(hor, 'lockup-v2-bars-horizontal', (1,2,4))
    export(stk, 'lockup-v2-bars-stacked', (1,2))
    # the lettering alone (the About page's title, at whole multiples)
    word, cap = wordmark(DEFAULTS)
    export(word, 'wordmark-v2-bars', (1,))
    ico = ROOT.parent/'v2-bars.ico'
    frames = {s: icon('v2-bars', s) for s in (16,32,48)}
    frames[48].save(ico, format='ICO', sizes=[(s,s) for s in frames], append_images=[frames[16], frames[32]])
    back = Image.open(ico)
    visible = lambda im: [p if p[3] else None for p in im.getdata()]
    for s,f in frames.items():
        if visible(back.ico.getimage((s,s)).convert('RGBA')) != visible(f): raise ValueError(f'ico {s}px differs')
    frames[32].save(ROOT.parent/'v2-bars-32.png')
    print('horizontal', hor.size, 'stacked', stk.size, 'wordmark', word.size, 'cap line', cap)

if __name__ == '__main__': main()
