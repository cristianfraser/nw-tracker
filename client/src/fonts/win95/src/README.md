# NW Win95 Sans Ext and NW Win95 Figures (CC BY-SA 3.0, ../LICENSE-nw-win95-sans-ext.txt)

`regular.txt` and `bold.txt` are the source; `build.py` writes the four `../nw_win95_*.woff2`.
It reads lou's two WOFF2 files in `..` for the base glyphs and metrics. Needs Python with
`fonttools` and `brotli` (a throwaway venv will do): `python build.py`, output is deterministic.
After adding code points run `python build.py --print-ranges` and paste the `unicode-range` lists into `styles/fonts.css`.
`[sans]`: `glyph U+XXXX top=N` + pixel rows (`#`/`.`; top = px above the baseline; row length = advance),
`accent NAME` + rows, `compose U+XXXX base=c accent=NAME dx= top=` (`below=`, `squash=` cut rows of lou's letter).
`[figures]`: `cell N` (the advance), `take U+XXXX dx=` (a sans or lou glyph), `space`, `glyph`;
`width=` narrows one glyph (separators and spaces take half a cell).
