# Generates preview.dng: a 32x24 RGB preview in IFD0 and a 64x48 Bayer mosaic
# in a SubIFD, like a camera file. Usage: python make_preview_dng.py preview.dng
import sys, numpy as np, tifffile
# DNG layout: IFD0 = small RGB preview, SubIFD = the raw Bayer mosaic.
h, w = 48, 64
cfa = np.zeros((h, w), np.uint16)
x = np.linspace(500, 3500, w).astype(np.uint16)
cfa[0::2, 0::2] = x[0::2]; cfa[0::2, 1::2] = 2000; cfa[1::2, 0::2] = 2000; cfa[1::2, 1::2] = x[::-1][1::2]
thumb = np.zeros((24, 32, 3), np.uint8); thumb[..., 0] = np.linspace(0, 255, 32).astype(np.uint8); thumb[..., 2] = 128
dng = [(50706, 'B', 4, (1, 4, 0, 0), True), (50708, 's', 0, 'AkarBox Test', True),
       (50721, '2i', 9, (10000,10000, 0,10000, 0,10000, 0,10000, 10000,10000, 0,10000, 0,10000, 0,10000, 10000,10000), True),
       (50778, 'H', 1, 21, True)]
with tifffile.TiffWriter(sys.argv[1]) as t:
    t.write(thumb, photometric='rgb', subfiletype=1, subifds=1, extratags=dng, metadata=None)
    t.write(cfa, photometric=32803, metadata=None, extratags=[(33421, 'H', 2, (2, 2), True), (33422, 'B', 4, (0, 1, 1, 2), True), (50717, 'I', 1, 4095, True)])
