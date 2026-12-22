"""Drives tuner.html's real controls in headless Chrome: a copy with a test script appended, result read from the DOM."""
import json, re, subprocess, tempfile, html; from pathlib import Path
ROOT = Path(__file__).resolve().parent
CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
TEST = r"""<script>
(async () => {
  const log = [], check = (name, ok) => log.push((ok ? 'ok   ' : 'FAIL ') + name);
  const readout = () => $('readout').textContent, snap = () => $('one').toDataURL();
  const rows = [...document.querySelectorAll('#controls .row')];
  const start = JSON.stringify(state), startImage = snap();
  CONTROLS.forEach(([key, , min, max], i) => {
    const [minus, plus] = rows[i].querySelectorAll('button'), range = rows[i].querySelector('input');
    const slide = v => { range.value = v; range.dispatchEvent(new Event('input', { bubbles: true })); };
    const home = state[key], lo = () => +range.min, other = home === max ? lo() : max;
    const before = snap(); slide(other);
    check(key + ' slider sets ' + other, state[key] === other && JSON.parse($('json').textContent)[key] === other && snap() !== before);
    slide(min); minus.click(); check(key + ' - stops at min ' + lo(), state[key] === lo());
    const floor = lo(); plus.click(); check(key + ' + steps up', state[key] === floor + 1 && range.value === String(floor + 1));
    slide(max); plus.click(); check(key + ' + stops at max', state[key] === max);
    minus.click(); check(key + ' - steps down', state[key] === max - 1);
    slide(home);
  });
  const control = key => rows[CONTROLS.findIndex(c => c[0] === key)];
  const button = (key, i) => control(key).querySelectorAll('button')[i].click();
  const width = current().width;
  button('nLegRight', 0);                                  // the default right edge is +1: take the leg to 1 px
  button('nLegLeft', 0); check('left edge cannot go in while the leg is 1px', state.nLegLeft === 0);
  button('nLegRight', 1); button('nLegLeft', 0);
  check('right +1, left -1: leg 1px, N 9px, lockup 1px shorter', state.nLegLeft === -1 && state.nLegRight === 1
        && current().width === width - 1 && readout().includes('leg 1 px wide, N 9 px wide'));
  button('nLegRight', 0); check('right edge cannot drop below the left one', state.nLegRight === 1
        && control('nLegRight').querySelector('input').min === '1');
  $('reset').click();
  const push = $('push'), withPush = snap(); push.click();
  check('push checkbox changes the render', !push.checked && snap() !== withPush);
  const left = $('notchL'), right = $('notchR');
  check('notch defaults: left off, right on', !left.checked && right.checked);
  for (const [box, key] of [[left, 'tNotchLeft'], [right, 'tNotchRight']]) {
    const before = snap(); box.click();
    check(key + ' checkbox changes the render', snap() !== before && JSON.parse($('json').textContent)[key] === box.checked);
  }
  $('zoom').value = '4'; $('zoom').dispatchEvent(new Event('change'));
  check('zoom 4x', $('main').width === current().width * 4);
  state.tRGap = 7; update(); $('reset').click();
  check('reset restores defaults', JSON.stringify(state) === start && push.checked && !left.checked && right.checked && snap() === startImage);
  let blob, name;
  const make = URL.createObjectURL;
  URL.createObjectURL = b => { blob = b; return make(b); };
  HTMLAnchorElement.prototype.click = function () { name = this.download; };
  document.querySelector('[data-k="1"]').click();
  for (let i = 0; i < 100 && !name; i++) await new Promise(r => setTimeout(r, 20));
  const bitmap = blob && await createImageBitmap(blob);
  check(`1x download ${name} ${blob && blob.type} ${bitmap && bitmap.width + 'x' + bitmap.height}`,
        !!bitmap && blob.type === 'image/png' && bitmap.width === current().width && bitmap.height === current().height);
  document.body.append(Object.assign(document.createElement('textarea'), { id: 'result', textContent: log.join('\n') }));
})();
</script></body>"""
with tempfile.TemporaryDirectory(dir=ROOT.parent) as tmp:
    page = Path(tmp)/'driven.html'
    page.write_text((ROOT/'tuner.html').read_text().replace('</body>', TEST))
    dom = subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
        f'--user-data-dir={tmp}/profile', '--virtual-time-budget=10000', '--dump-dom', page.as_uri()],
        capture_output=True, text=True, timeout=60).stdout
m = re.search(r'<textarea id="result">([^<]*)</textarea>', dom)
if not m: raise SystemExit('the test script did not finish')
print(html.unescape(m.group(1)))
