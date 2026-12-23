"""Rebuild the viewer WOFF2 files from web/fonts using fonttools[woff]."""
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

FONTS = Path(__file__).resolve().parents[1] / "web/fonts"

for name in ("OpenSans-Variable", "Spectral-SemiBold"):
    font = TTFont(FONTS / f"{name}.ttf", recalcTimestamp=False)
    options = subset.Options()
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17, 25]  # Keep copyright and license.
    options.hinting = False
    builder = subset.Subsetter(options=options)
    # Complement the full-font unicode-range in viewer.css.
    builder.populate(unicodes=[cp for cp in font.getBestCmap() if (
        cp < 0x180 or 0x300 <= cp < 0x370 or 0x2000 <= cp <= 0x27FF or cp == 0xFEFF
    )])
    builder.subset(font)
    if "fvar" in font:
        # The viewer uses normal width. Keep the full weight axis.
        instantiateVariableFont(font, {"wdth": 100}, inplace=True)
    font.flavor = "woff2"
    font.save(FONTS / f"{name}-latin.woff2")
