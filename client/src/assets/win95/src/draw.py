"""Draws the marks (32 and 48 px) from shape masks and hand-placed pixels; writes text grids to grids/."""
from pathlib import Path
OUT = Path(__file__).resolve().parent / "grids"

def rows(text, x=0, y=0):
    return {(x+i, y+j) for j, r in enumerate(text.split()) for i, c in enumerate(r) if c == '#'}
def rect(x, y, w, h):
    return {(i, j) for i in range(x, x+w) for j in range(y, y+h)}
def poly(*pts):
    xs=[p[0] for p in pts]; ys=[p[1] for p in pts]; out=set()
    for j in range(min(ys), max(ys)):
        for i in range(min(xs), max(xs)):
            cx, cy, inside = i+.5, j+.5, False
            for (x1,y1),(x2,y2) in zip(pts, pts[1:]+pts[:1]):
                if (y1>cy)!=(y2>cy) and cx < x1+(cy-y1)*(x2-x1)/(y2-y1): inside = not inside
            if inside: out.add((i,j))
    return out
def disc(x, y, w, h):
    return {(i,j) for i in range(x,x+w) for j in range(y,y+h)
            if ((i+.5-x-w/2)/(w/2))**2+((j+.5-y-h/2)/(h/2))**2 <= 1.02}
def around(m):
    return {(x+a,y+b) for x,y in m for a,b in ((1,0),(-1,0),(0,1),(0,-1))}-m
def move(m, dx, dy): return {(x+dx,y+dy) for x,y in m}

class Canvas:
    def __init__(s, n): s.n, s.p = n, {}
    def put(s, m, c):
        for x,y in m:
            if 0<=x<s.n and 0<=y<s.n: s.p[(x,y)] = c
    def solid(s, mask, face, hi=None, lo=None, depth=0, side=None):
        """extruded, outlined object, light from the top left"""
        ext = set()
        for d in range(1, depth+1): ext |= move(mask, d, d)
        ext -= mask
        s.put(around(mask|ext), 'k')
        s.put(ext, side)
        s.put(mask, face)
        if lo: s.put({(x,y) for x,y in mask if (x+1,y) not in mask or (x,y+1) not in mask}, lo)
        if hi: s.put({(x,y) for x,y in mask if (x-1,y) not in mask or (x,y-1) not in mask}, hi)
    def shadow(s, d=1):
        """solid d px drop shadow under the black outline; art must leave room for it"""
        for x,y in [p for p,c in s.p.items() if c=='k']:
            for i in range(1,d+1):
                q=(x+i,y+i)
                if q in s.p: continue
                if q[0]>=s.n or q[1]>=s.n: raise ValueError(f'shadow clipped at {q} on {s.n}px canvas')
                s.p[q]='d'
    def trail(s, squares):
        """loose squares (x, y, size, colour) dissolving to the left; 3 px and larger get an outline"""
        for x,y,z,c in squares:
            m = rect(x,y,z,z)
            if z>=3: s.put(around(m), 'k')
            s.put(m, c)
    def save(s, name):
        (OUT/f"{name}-{s.n}.txt").write_text(''.join(
            ''.join(s.p.get((x,y),'.') for x in range(s.n))+'\n' for y in range(s.n)))

def shear(m, h0, h, every):
    return {(x + (h0+h-1-y)//every, y) for x,y in m}

# --- dollar signs ---------------------------------------------------------
def S(w, bar, gap, vert):
    """an S built from three bars and two verticals, corners nipped"""
    top = rect(0,0,w,bar) - {(0,0),(1,0),(2,0),(0,1),(w-1,0)}
    mid = rect(0,bar+gap,w,bar) - {(0,bar+gap),(1,bar+gap),(0,bar+gap+1),(w-1,2*bar+gap-1),(w-2,2*bar+gap-1),(w-1,2*bar+gap-2)}
    H = 3*bar+2*gap
    bot = rect(0,H-bar,w,bar) - {(w-1,H-1),(w-2,H-1),(w-3,H-1),(w-1,H-2),(0,H-1)}
    return top | mid | bot | rect(0,bar,vert,gap) | rect(w-vert,2*bar+gap,vert,gap)
def dollar32(x, y):   # 14 wide, 23 tall
    return move(S(14,3,4,4), x, y+3) | rect(x+5, y, 4, 3) | rect(x+5, y+20, 4, 3)
def dollar48(x, y):   # 20 wide, 34 tall
    return move(S(20,4,6,6), x, y+5) | rect(x+7, y, 6, 5) | rect(x+7, y+29, 6, 5)
S_MID = """
.######
###....
###....
.#####.
....###
....###
######."""
def dollar_small(x, y):   # 7 wide, 11 tall, for coins and notes
    return rows(S_MID, x, y+2) | rect(x+2, y, 2, 2) | rect(x+2, y+9, 2, 2)

def arrow_up(cx, y, hw, hh, sw, h):
    """head half-width hw and height hh, stem width sw, total height h; centred on the line x=cx"""
    return poly((cx,y),(cx+hw,y+hh),(cx-hw,y+hh)) | rect(cx-sw//2, y+hh, sw, h-hh)

# --- V1 extruded dollar + arrow -------------------------------------------
c=Canvas(32)
c.trail([(1,9,3,'G'),(0,15,2,'g'),(2,19,3,'G'),(0,24,1,'g'),(2,26,2,'g'),(1,5,1,'g')])
c.solid(arrow_up(24,2,5,7,4,24), 'y', 'w', 'o', 1, 'o')
c.solid(shear(dollar32(5,6),6,23,10), 'G', 'w', None, 1, 'g')
c.shadow(); c.save('v1-extruded')
c=Canvas(48)
c.trail([(3,14,5,'G'),(0,10,2,'g'),(1,21,3,'g'),(4,27,4,'G'),(0,33,2,'g'),(3,37,5,'G'),(1,44,2,'g'),(6,7,2,'g')])
c.solid(arrow_up(35,2,8,10,6,39), 'y', 'w', 'o', 2, 'o')
c.solid(shear(dollar48(10,8),8,34,11), 'G', 'w', None, 2, 'g')
c.shadow(2); c.save('v1-extruded')

# --- V2 bar-chart arrow + $ coin ------------------------------------------
def coin(c, x, y, d, sym, depth):
    c.solid(disc(x,y,d,d), 'y', 'w', 'o', depth, 'o')
    c.put(sym, 'k')
c=Canvas(32)
c.trail([(1,9,2,'T'),(5,11,3,'T'),(2,5,1,'t')])
c.solid(rect(4,18,5,9), 'T', 'w', 't', 2, 't')
c.solid(rect(11,13,5,14), 'T', 'w', 't', 2, 't')
c.solid(arrow_up(21,1,7,8,6,26), 'T', 'w', 't', 2, 't')
coin(c,1,14,14,dollar_small(4,15),2)
c.shadow(); c.save('v2-bars')
c=Canvas(48)
c.trail([(2,13,3,'T'),(8,15,4,'T'),(3,7,2,'t'),(12,9,2,'t'),(1,19,1,'t')])
c.solid(rect(8,27,7,13), 'T', 'w', 't', 3, 't')
c.solid(rect(19,20,7,20), 'T', 'w', 't', 3, 't')
c.solid(arrow_up(32,2,10,12,10,38), 'T', 'w', 't', 3, 't')
big = {(x*2+i, y*2+j) for x,y in dollar_small(0,0) for i in (0,1) for j in (0,1)}
coin(c,1,19,22,move(big,5,19),3)
c.shadow(2); c.save('v2-bars')

# --- V3 tilted banknote + arrow -------------------------------------------
def note(n, x, y, w, h, rise, depth, sym_scale):
    c=n
    body = {(x+i, y+rise-(i*rise)//(w-1)+j) for i in range(w) for j in range(h)}
    c.solid(body, 'g', 'G', None, depth, 'b')
    inner = {(x+i, y+rise-(i*rise)//(w-1)+j) for i in range(2,w-2) for j in range(2,h-2)}
    c.put({(a,b) for a,b in inner if (a+b)%2}, 'G')
    cx = x+w//2; cy = y+rise//2+h//2
    sym = dollar_small(0,0)
    sym = {(a*sym_scale+i, b*sym_scale+j) for a,b in sym for i in range(sym_scale) for j in range(sym_scale)}
    sym = move(sym, cx-7*sym_scale//2, cy-11*sym_scale//2)
    c.put(disc(cx-6*sym_scale, cy-7*sym_scale, 12*sym_scale, 14*sym_scale) & body, 'w')
    c.put(sym, 'g')
c=Canvas(32)
c.trail([(1,21,3,'g'),(0,16,2,'G'),(2,27,2,'g'),(5,13,1,'g'),(1,11,1,'G')])
c.solid(poly((11,11),(21,4),(19,2),(29,1),(28,11),(26,9),(16,16),(12,16)), 'y','w','o',1,'o')
note(c,6,10,22,13,5,2,1)
c.shadow(); c.save('v3-banknote')
c=Canvas(48)
c.trail([(1,31,5,'g'),(2,22,3,'G'),(3,40,3,'g'),(8,19,2,'g'),(1,16,1,'G'),(0,27,2,'g'),(10,44,2,'g')])
c.solid(poly((15,17),(31,6),(28,3),(43,2),(42,17),(38,13),(23,24),(17,24)), 'y','w','o',2,'o')
note(c,10,16,31,18,8,3,1)
c.shadow(2); c.save('v3-banknote')

# --- V4 the stroke of the $ is the arrow: S first, then the arrow on top ----
def stroke(c, head, shaft):
    c.put(around(shaft) - head, 'k'); c.put(shaft, 'y')
    c.put({(x,y) for x,y in shaft if (x-1,y) not in shaft}, 'w')
    c.put({(x,y) for x,y in shaft if (x+1,y) not in shaft}, 'o')
    c.solid(head, 'y','w','o',0,None)
c=Canvas(32)
c.trail([(1,12,3,'G'),(0,18,2,'g'),(2,22,3,'g'),(4,7,2,'g'),(1,8,1,'g'),(4,28,1,'g')])
c.solid(move(S(18,3,4,4),8,10), 'G','w','g',0,None)
stroke(c, poly((17,1),(24,8),(10,8)), rect(16,8,2,22))
c.shadow(); c.save('v4-arrowstroke')
c=Canvas(48)
c.trail([(3,19,5,'G'),(1,27,3,'g'),(4,33,4,'g'),(7,11,3,'g'),(2,13,2,'g'),(3,42,2,'g'),(7,45,1,'g')])
c.solid(move(S(28,4,6,6),11,15), 'G','w','g',0,None)
stroke(c, poly((25,1),(37,13),(13,13)), rect(23,13,4,31))
c.shadow(2); c.save('v4-arrowstroke')

# --- V5 a $ coin taking off ------------------------------------------------
c=Canvas(32)
c.trail([(7,20,4,'y'),(3,24,3,'y'),(1,28,2,'o'),(3,18,2,'o'),(11,27,2,'o'),(1,22,1,'o'),(7,29,1,'o')])
c.solid(poly((16,9),(25,3),(22,1),(30,1),(30,9),(28,7),(20,13)), 'R','w','r',0,None)
coin(c,7,7,18,dollar_small(13,10) | move(dollar_small(13,10),1,0),2)
c.shadow(); c.save('v5-coin')
c=Canvas(48)
c.trail([(11,31,6,'y'),(5,37,4,'y'),(1,42,3,'o'),(4,27,3,'o'),(17,41,3,'o'),(2,33,2,'o'),(11,45,2,'o')])
c.solid(poly((24,13),(37,5),(33,2),(45,1),(44,14),(41,10),(30,19)), 'R','w','r',0,None)
big = {(x*2+i, y*2+j) for x,y in dollar_small(0,0) for i in (0,1) for j in (0,1)}
coin(c,11,10,28,move(big,18,13),3)
c.shadow(2); c.save('v5-coin')
