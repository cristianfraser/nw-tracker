"""Writes figure-coverage.json: what each theme's figures stack (--font-figures) draws the characters
of figure-chars.json with. figureCoverage.test.ts checks the manifest against the CSS and the font
files and does the width assertions; it cannot read a WOFF2, hence this script.

Run it after changing a font file, a @font-face rule, a --font-figures value, the themes or the list.
Needs Python with fonttools and brotli (a throwaway venv will do):

    python client/src/fonts/figure-coverage.py
"""
import hashlib
import json
import re
from pathlib import Path

from fontTools.ttLib import TTFont

FONTS = Path(__file__).resolve().parent
SRC = FONTS.parent
STYLES = SRC / "styles"


def strip_comments(css):
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def descriptor(block, name):
    m = re.search(r"(?<![\w-])%s\s*:\s*([^;]+);" % name, block)
    return " ".join(m.group(1).split()) if m else None


def bundled_faces():
    """The @font-face rules that load a file, in declaration order."""
    faces = []
    for block in re.findall(r"@font-face\s*\{([^}]*)\}", strip_comments((STYLES / "fonts.css").read_text())):
        url = re.search(r'url\(\s*"\.\./fonts/([^"]+)"', block)
        if not url:
            continue
        if descriptor(block, "size-adjust"):
            raise SystemExit("size-adjust on a bundled face changes its advances: teach this script and the test")
        faces.append(
            {
                "family": descriptor(block, "font-family").strip('"'),
                "style": descriptor(block, "font-style") or "normal",
                "weight": descriptor(block, "font-weight") or "400",
                "file": url.group(1),
                "unicodeRange": descriptor(block, "unicode-range") or "U+0-10FFFF",
            }
        )
    return faces


def figures_stack(theme):
    file = STYLES / "tokens.css" if theme == "default" else STYLES / "themes" / (theme + ".css")
    value = descriptor(strip_comments(file.read_text()), "--font-figures")
    if value is None:
        raise SystemExit("%s declares no --font-figures" % file)
    return [family.strip().strip('"') for family in value.split(",")]


def measure(file, code_points):
    font = TTFont(FONTS / file)
    cmap = font.getBestCmap()
    present = {cp: cmap[cp] for cp in code_points if cp in cmap}
    weights = {None}
    if "fvar" in font:
        axis = next((a for a in font["fvar"].axes if a.axisTag == "wght"), None)
        if axis:
            weights = {int(axis.minValue), 400, 700, int(axis.maxValue)}
    advances = {}
    if weights == {None}:
        advances["static"] = {"U+%04X" % cp: font["hmtx"][glyph][0] for cp, glyph in present.items()}
    else:
        for weight in sorted(weights):
            glyphs = font.getGlyphSet(location={"wght": weight})
            advances[str(weight)] = {"U+%04X" % cp: round(glyphs[glyph].width, 2) for cp, glyph in present.items()}
    return {
        "sha256": hashlib.sha256((FONTS / file).read_bytes()).hexdigest(),
        "unitsPerEm": font["head"].unitsPerEm,
        "advances": advances,
    }


def main():
    themes_source = (SRC / "themePreference.ts").read_text()
    themes = re.findall(r'"([^"]+)"', re.search(r"APP_THEMES\s*=\s*\[([^\]]*)\]", themes_source).group(1))
    groups = json.loads((FONTS / "figure-chars.json").read_text())
    code_points = sorted({int(entry["codePoint"][2:], 16) for group in groups.values() for entry in group})
    faces = bundled_faces()
    measured = {}
    manifest = {}
    for theme in themes:
        stack = figures_stack(theme)
        theme_faces = []
        for family in stack:
            for face in faces:
                if face["family"] != family:
                    continue
                if face["file"] not in measured:
                    measured[face["file"]] = measure(face["file"], code_points)
                theme_faces.append({**face, **measured[face["file"]]})
        manifest[theme] = {"stack": stack, "faces": theme_faces}
    (FONTS / "figure-coverage.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")
    for theme, entry in manifest.items():
        print(theme, len(entry["faces"]), "faces")


if __name__ == "__main__":
    main()
