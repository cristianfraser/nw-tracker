# win95 brand logo

Original pixel art for the `win95` theme: `src/grids/` holds the marks as text (one letter per pixel, palette in
`render.py`; `v2-bars` is the one in use), `src/serif.txt` the small caps of the wordmark.
`python3 src/final.py` (needs Pillow) writes the PNGs and the `.ico` in this folder again.
The app draws `lockup-v2-bars-horizontal@2x.png` at 123×31 CSS px (`--brand-logo` in `styles/themes/win95.css`), and the
About page's title draws `wordmark-v2-bars@1x.png`, the lettering alone, at whole multiples (`--about-title-brand`).

The other scripts are the working tools the logo was drawn with, kept as they were: `draw.py` and `lockups.py` (the
exploration sheets), `tuner.html` (the page that tuned the wordmark, built by `make_tuner.py` from
`tuner.template.html`), and `drive_tuner.py` / `verify_tuner.py`, which expect a scratch folder and a browser.
