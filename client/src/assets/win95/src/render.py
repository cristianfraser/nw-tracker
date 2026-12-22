"""Renders grids/*.txt to PNG."""
from pathlib import Path
from PIL import Image
ROOT = Path(__file__).resolve().parent
PAL = dict(k='000000', r='800000', g='008000', o='808000', b='000080', p='800080', t='008080', s='c0c0c0',
           d='808080', R='ff0000', G='00ff00', y='ffff00', B='0000ff', P='ff00ff', T='00ffff', w='ffffff')
RGBA = {c: tuple(bytes.fromhex(h))+(255,) for c,h in PAL.items()}

def icon(name, n):
    lines = (ROOT/'grids'/f'{name}-{n}.txt').read_text().split('\n')
    lines = [l for l in lines if l]
    if len(lines) != n: raise ValueError(f'{name}-{n}: {len(lines)} rows')
    im = Image.new('RGBA', (n,n), (0,0,0,0))
    for y,l in enumerate(lines):
        if len(l) != n: raise ValueError(f'{name}-{n} row {y}: {len(l)} columns')
        for x,c in enumerate(l):
            if c != '.':
                if c not in RGBA: raise ValueError(f'{name}-{n} row {y} col {x}: {c!r}')
                if c not in 'kd' and (x == n-1 or y in (0,n-1)) and n > 16: raise ValueError(f'{name}-{n}: art clipped at {x},{y}')
                im.putpixel((x,y), RGBA[c])
    return im

def up(im, k): return im.resize((im.width*k, im.height*k), Image.NEAREST)

def export(im, stem, scales):
    allowed = set(RGBA.values()) | {(0,0,0,0)}
    bad = {c for _,c in im.getcolors(65536)} - allowed
    if bad: raise ValueError(f'{stem}: off-palette {bad}')
    for k in scales: up(im,k).save(ROOT.parent/f'{stem}@{k}x.png')
