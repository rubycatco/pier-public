"""Split Ark Pixel 12px into small WOFF2 files that the browser fetches only for the characters a title uses.

Ark Pixel (https://github.com/TakWolf/ark-pixel-font, SIL OFL 1.1) is one 566 KB file per locale. Pixel Pier sets page
titles in it, so this writes one file for Latin and the symbols before the CJK blocks, taken from the `latin` build so
that ambiguous punctuation such as `·` stays narrow, and files of at most CHUNK characters for the rest, taken from
the `zh_hans` build. ark-pixel.css lists them with `unicode-range`. Ranges bridge gaps of up to GAP code points, so the
CSS stays small; a character in such a gap that the font lacks costs one extra download, then falls back.
`?no-inline` keeps Vite from writing the smallest files into the CSS that every look loads.

Run from this directory with the release's two proportional `otf.woff2` files (T-802 used 2026.11.10):

    uv run --with fonttools --with brotli split.py ark-pixel-12px-proportional-latin.otf.woff2 \
        ark-pixel-12px-proportional-zh_hans.otf.woff2
"""

import pathlib
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

FAMILY = "Ark Pixel"
CHUNK = 512
GAP = 256
# Everything below the CJK radicals comes from the Latin build: ASCII and Latin-1 in one file, the rest in another.
LATIN_1_END = 0x100
CJK_START = 0x2E80


def write_subset(source: str, codepoints: list[int], name: str) -> None:
    # Keep the release's timestamp so the same input always writes the same bytes.
    font = TTFont(source, recalcTimestamp=False)
    options = subset.Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.notdef_outline = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=codepoints)
    subsetter.subset(font)
    font.flavor = "woff2"
    font.save(name)


def span(codepoints: list[int]) -> str:
    """The file's characters as ranges, merged across gaps shorter than GAP so emoji or Hangul fetch nothing."""
    spans: list[list[int]] = []
    for point in codepoints:
        if spans and point - spans[-1][1] <= GAP:
            spans[-1][1] = point
        else:
            spans.append([point, point])
    return ", ".join(f"U+{a:X}" if a == b else f"U+{a:X}-{b:X}" for a, b in spans)


def main(latin: str, hans: str) -> None:
    here = pathlib.Path(__file__).parent
    for old in here.glob("ark-pixel-*.woff2"):
        old.unlink()
    latin_points = sorted(p for p in TTFont(latin).getBestCmap() if p < CJK_START)
    hans_points = sorted(p for p in TTFont(hans).getBestCmap() if p >= CJK_START)
    groups = [
        (latin, [p for p in latin_points if p < LATIN_1_END]),
        (latin, [p for p in latin_points if p >= LATIN_1_END]),
    ] + [(hans, hans_points[i : i + CHUNK]) for i in range(0, len(hans_points), CHUNK)]
    rules = [
        "/* Written by split.py from Ark Pixel 12px (SIL OFL 1.1, public/OFL-ArkPixel.txt). Do not edit by hand. */",
    ]
    for index, (source, points) in enumerate(groups):
        name = f"ark-pixel-{index:02d}.woff2"
        write_subset(source, points, str(here / name))
        rules.append(
            "@font-face {\n"
            f'  font-family: "{FAMILY}";\n'
            f'  src: url("./{name}?no-inline") format("woff2");\n'
            "  font-weight: 400;\n"
            "  font-display: swap;\n"
            f"  unicode-range: {span(points)};\n"
            "}"
        )
    (here / "ark-pixel.css").write_text("\n".join(rules) + "\n")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
