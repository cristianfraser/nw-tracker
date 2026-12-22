"""N and W redrawn for cap heights 11..17: thick diagonals stay 2 px, thin strokes 1 px, widths stay 10 and 14."""
from math import floor
from render import ROOT

def rows(ink, w, h): return [''.join('#' if (x,y) in ink else '.' for x in range(w)) for y in range(h)]

def N(h):
    ink = {(x,0) for x in (0,1,2,7,8,9)} | {(x,h-1) for x in (0,1,2,8)}
    for y in range(1,h-1):
        d = int(1 + 6*(y-1)/(h-3) + .5)                       # left pixel of the 2 px diagonal
        ink |= {(1,y), (d,y), (d+1,y), (8,y)}
    return rows(ink, 10, h)

def W(h):
    ink = {(x,0) for x in (0,1,2,3,6,7,8,11,12,13)} | {(x,y) for x in (4,10) for y in (h-2,h-1)}
    n = h-3                                                   # rows 1 .. h-3 hold the slanted strokes
    for i in range(n):
        y, t = i+1, i/(n-1)
        a, b, c = int(1+2*t+.5), int(7+2*t+.5), int(12-2*t+.5)
        ink |= {(a,y), (a+1,y), (b,y), (b+1,y), (c,y)}
        if t >= .25: ink.add((6 if t < .8 else 5, y))         # inner thin stroke
    return rows(ink, 14, h)

def legged_N(base, bottom, top, left=0, right_w=0):
    """base is the N of this cap height. Its left upright ends `bottom` px lower and starts `top` px higher. Its left
    edge moves `left` px outwards and its right edge `right_w` px inwards (both may be negative); the serifs keep
    1 px of overhang, so the N is 10 + left wide and the right upright never moves.
    Returns the rows and the row of the first one relative to the cap line; column 0 is the letter's left edge.
    A moved top or right edge redraws the 2 px diagonal from the leg, so the two stay joined."""
    if 1 + left + right_w < 1: raise ValueError(f'N left leg would be {1 + left + right_w} px wide')
    h = len(base)
    ink = {(x,y) for y,r in enumerate(base) for x,c in enumerate(r) if c == '#'}
    t, b = -top, h-1+bottom                                    # rows of the left serifs
    right = {(7,0),(8,0),(9,0)} | {(8,y) for y in range(1,h)}
    if top or right_w:
        diagonal = set()
        for y in range(t+1, h-1):
            d = floor(1 + right_w + (6-right_w)*(y-t-1)/(h-3-t) + .5)
            diagonal |= {(d,y), (d+1,y)}
    else:                                                      # keep the diagonal as drawn
        diagonal = ink - right - {(x,y) for x in (0,1,2) for y in (0,h-1)} - {(1,y) for y in range(1,h)}
        diagonal |= {(1,1), (2,1)}
    leg = {(x,y) for x in range(-left, 3+right_w) for y in (t,b)} | {(x,y) for x in range(1-left, 2+right_w) for y in range(t,b+1)}
    ink = right | diagonal | leg
    first, last = min(y for _,y in ink), max(y for _,y in ink)
    return [''.join('#' if (x,y) in ink else '.' for x in range(-left,10)) for y in range(first,last+1)], first

LEG = range(-3, 4)
EDGE = range(-2, 3)                                             # how far each side of the 1 px leg moves
def grids():
    hand = {}
    for block in (ROOT/'serif.txt').read_text().split('\n\n'):
        lines = [l for l in block.split('\n') if l and not l.startswith('# ')]
        hand[lines[0].split()[0]] = lines[1:]
    out = {}
    for h in range(11,18):
        n, w = (hand['N'], hand['W']) if h == 11 else (N(h), W(h))
        legs = {f'{b},{t},{l},{r}': legged_N(n,b,t,l,r) for b in LEG for t in LEG for l in EDGE for r in EDGE if l + r >= 0}
        if legs['0,0,0,0'] != (n, 0): raise ValueError(f'N {h}: an unmoved leg changed the letter')
        out[h] = {'W': w, 'N': legs}
    return out
