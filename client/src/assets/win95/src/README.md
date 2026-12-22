# win95 brand logo

Original pixel art for the `win95` theme: `src/grids/` holds the marks as text (one letter per pixel, palette in
`render.py`; `v2-bars` is the one in use), `src/serif.txt` the small caps of the wordmark.
`python3 src/final.py` (needs Pillow) writes the PNGs and the `.ico` in this folder again.
The app draws `lockup-v2-bars-horizontal@2x.png` at 123×31 CSS px (`--brand-logo` in `styles/themes/win95.css`).
