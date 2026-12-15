#!/usr/bin/env python3
"""otf2ttf.py - turn a CFF font (OTF) into a TrueType one (glyf/loca), which LiveCockpit's
font rasteriser (apps/livecockpit/bmw_font.js) reads. Keeps Basic Latin + Latin-1 only.

    py tools/da-kombi/otf2ttf.py <in.otf> <out.ttf>

Needs fontTools (pip install --user fonttools). Called by extract.js; nothing BMW's is in here.
"""
import sys
from fontTools.ttLib import TTFont, newTable
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools import subset


def main(src, dst):
    font = TTFont(src)
    opts = subset.Options()
    opts.layout_features = ['*']
    opts.name_IDs = ['*']
    opts.notdef_outline = True
    s = subset.Subsetter(options=opts)
    s.populate(unicodes=list(range(0x20, 0x7F)) + list(range(0xA0, 0x100)))
    s.subset(font)

    order = font.getGlyphOrder()
    gs = font.getGlyphSet()
    glyf = newTable('glyf')
    glyf.glyphOrder = order
    glyf.glyphs = {}
    for name in order:
        pen = TTGlyphPen(gs)
        gs[name].draw(Cu2QuPen(pen, max_err=1.0, reverse_direction=True))
        glyf[name] = pen.glyph()
    font['glyf'] = glyf
    font['loca'] = newTable('loca')
    for t in ('CFF ', 'CFF2', 'VORG'):
        if t in font:
            del font[t]
    post = font['post']
    post.formatType = 2.0
    post.extraNames = []
    post.mapping = {}
    post.glyphOrder = order
    maxp = font['maxp']
    maxp.tableVersion = 0x00010000
    for k in ('maxZones', 'maxTwilightPoints', 'maxStorage', 'maxFunctionDefs', 'maxInstructionDefs',
              'maxStackElements', 'maxSizeOfInstructions', 'maxComponentElements', 'maxComponentDepth'):
        setattr(maxp, k, 1 if k == 'maxZones' else 0)
    font['head'].glyphDataFormat = 0
    font.sfntVersion = '\x00\x01\x00\x00'
    font.save(dst)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit('usage: otf2ttf.py <in.otf> <out.ttf>')
    main(sys.argv[1], sys.argv[2])
