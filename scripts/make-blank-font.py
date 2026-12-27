"""Makes the font of the invisible text ClearTag puts over a scanned page (needs fontTools).

Every glyph is empty. They differ only in how wide they are, so that a word of invisible text is
about as wide as the printed word under it, and a word highlighted in a PDF reader is the word on
the page. Prints the font as base64 for src/core/blankfont.ts.
"""
import base64, io
from fontTools.fontBuilder import FontBuilder
from fontTools.ttLib.tables._g_l_y_f import Glyph

WIDTHS = list(range(100, 1201, 50))
names = ['.notdef'] + [f'w{w}' for w in WIDTHS]
fb = FontBuilder(1000, isTTF=True)
fb.setupGlyphOrder(names)
fb.setupCharacterMap({0x20: 'w250', 0xA0: 'w250'})
fb.setupGlyf({n: Glyph() for n in names})
fb.setupHorizontalMetrics({'.notdef': (500, 0), **{f'w{w}': (w, 0) for w in WIDTHS}})
fb.setupHorizontalHeader(ascent=900, descent=-220)
fb.setupNameTable({'familyName': 'ClearTag Blank', 'styleName': 'Regular', 'psName': 'ClearTagBlank', 'version': '1.0'}, mac=False)
fb.setupOS2(sTypoAscender=900, sTypoDescender=-220, usWinAscent=900, usWinDescent=220, fsType=0)
fb.setupPost(keepGlyphNames=False)
fb.font['head'].created = fb.font['head'].modified = 3849000000
fb.font.recalcTimestamp = False
b = io.BytesIO(); fb.save(b)
print(base64.b64encode(b.getvalue()).decode())
