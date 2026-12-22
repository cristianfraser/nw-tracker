"""Screenshots tuner.html in headless Chrome and compares its canvas output with the exported PNGs."""
import base64, io, re, subprocess, sys, tempfile; from pathlib import Path
from PIL import Image
ROOT = Path(__file__).resolve().parent
CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
def chrome(query, *args):
    with tempfile.TemporaryDirectory(dir=ROOT.parent) as profile:
        return subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
            f'--user-data-dir={profile}', '--window-size=1280,900', *args, (ROOT/'tuner.html').as_uri()+query],
            capture_output=True, text=True, timeout=60).stdout
for name, q in (('default',''), ('a','?nLegBottom=-3&nLegTop=-3'), ('b','?nLegBottom=3&nLegTop=3&nwUp=3&nwDown=3')):
    chrome(q, f'--screenshot={ROOT}/tuner-{name}.png')
urls = re.search(r'<textarea id="dump">([^<]+)</textarea>', chrome('?dump=1', '--dump-dom')).group(1).split()
for k, url in zip((1,2,4), urls):
    got = Image.open(io.BytesIO(base64.b64decode(url.split(',')[1]))).convert('RGBA')
    want = Image.open(ROOT/'out'/f'lockup-v2-bars-horizontal@{k}x.png').convert('RGBA')
    vis = lambda im: [p if p[3] else None for p in im.getdata()]
    print(f'{k}x', got.size, want.size, 'IDENTICAL' if got.size == want.size and vis(got) == vis(want) else 'DIFFERENT')

# the page and final.py must also agree away from the defaults
sys.path.insert(0, str(ROOT))
from final import DEFAULTS, lockup
for change in (dict(nLegBottom=-3, nLegTop=-3), dict(nLegBottom=3, nLegTop=3, nwUp=3, nwDown=3), dict(nLegBottom=-2), dict(nLegLeft=2, nLegRight=2), dict(nLegLeft=1, nLegRight=1, nLegTop=-3, nLegBottom=-3),
               dict(nLegLeft=-1, nLegRight=1), dict(nLegLeft=-2, nLegRight=2, nwUp=2), dict(nLegLeft=2, nLegRight=-2),
               dict(tNotchLeft=1), dict(tNotchRight=0), dict(tNotchLeft=1, tLeftEar=1, tRightEar=-12)):
    q = '?dump=1&' + '&'.join(f'{k}={v}' for k,v in change.items())
    url = re.search(r'<textarea id="dump">([^<]+)</textarea>', chrome(q, '--dump-dom')).group(1).split()[0]
    got = Image.open(io.BytesIO(base64.b64decode(url.split(',')[1]))).convert('RGBA')
    want = lockup(dict(DEFAULTS, **change))
    vis = lambda im: [p if p[3] else None for p in im.getdata()]
    print(change, got.size, 'IDENTICAL' if got.size == want.size and vis(got) == vis(want) else 'DIFFERENT')
