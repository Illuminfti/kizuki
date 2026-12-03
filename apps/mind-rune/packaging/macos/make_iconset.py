#!/usr/bin/env python3
"""Draw the Kizuki mark into a macOS .iconset directory, using only the standard library.

The mark is the solid triangle the Mind Explorer brand lockup uses
(apps/mind-explorer/public/index.html, path "M8 1.75L14.5 13.25H1.5L8 1.75Z"),
set in the Mind OS porcelain ink on an anodized graphite tile. Output is
byte-for-byte deterministic. Turn the directory into an .icns with
`iconutil -c icns`.

Usage: make_iconset.py <output.iconset>
"""

import math
import struct
import sys
import zlib
from pathlib import Path

# Mind OS dark palette (src/theme.rs): surface_elevated, canvas, ink.
TILE_TOP = (0x20, 0x23, 0x2A)
TILE_BOTTOM = (0x10, 0x11, 0x14)
MARK = (0xEC, 0xEB, 0xE8)

# macOS app icon grid on a 1024 canvas: an 824 tile inset by 100, corner radius 185.4.
TILE_INSET = 100.0
TILE_RADIUS = 185.4
SHADOW_OFFSET = 10.0
SHADOW_SOFTNESS = 18.0
SHADOW_ALPHA = 0.28

# Brand path in its 16-unit box, scaled so the mark spans 440 of 1024.
MARK_POINTS = ((8.0, 1.75), (14.5, 13.25), (1.5, 13.25))
MARK_UNIT = 440.0 / 13.0
# Optical centre: halfway between the box centre (7.5) and the centroid (~9.42).
MARK_ANCHOR = (8.0, 8.46)

SIZES = (
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
)


def clamp01(value):
    return 0.0 if value < 0.0 else 1.0 if value > 1.0 else value


def rounded_rect_distance(x, y, centre, half, radius):
    qx = abs(x - centre) - (half - radius)
    qy = abs(y - centre) - (half - radius)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    return outside + min(max(qx, qy), 0.0) - radius


def triangle_edges(scale):
    ax, ay = MARK_ANCHOR
    points = [((px - ax) * MARK_UNIT + 512.0) * scale for px, _ in MARK_POINTS]
    points = list(zip(points, [((py - ay) * MARK_UNIT + 512.0) * scale for _, py in MARK_POINTS]))
    edges = []
    for index, (x0, y0) in enumerate(points):
        x1, y1 = points[(index + 1) % len(points)]
        length = math.hypot(x1 - x0, y1 - y0)
        # Outward normal for this clockwise (screen-space) winding.
        nx, ny = (y1 - y0) / length, -(x1 - x0) / length
        edges.append((nx, ny, -(nx * x0 + ny * y0)))
    return edges


def render(size):
    scale = size / 1024.0
    centre = 512.0 * scale
    half = (512.0 - TILE_INSET) * scale
    radius = TILE_RADIUS * scale
    shadow_offset = SHADOW_OFFSET * scale
    softness = max(SHADOW_SOFTNESS * scale, 1.0)
    edges = triangle_edges(scale)
    top = centre - half
    rows = bytearray()
    for py in range(size):
        y = py + 0.5
        t = clamp01((y - top) / (2.0 * half))
        bg = [TILE_TOP[i] + (TILE_BOTTOM[i] - TILE_TOP[i]) * t for i in range(3)]
        rows.append(0)
        for px in range(size):
            x = px + 0.5
            tile = clamp01(0.5 - rounded_rect_distance(x, y, centre, half, radius))
            shadow_d = rounded_rect_distance(x, y - shadow_offset, centre, half, radius)
            shadow = SHADOW_ALPHA * clamp01(1.0 - (shadow_d + softness * 0.25) / softness)
            mark_d = max(nx * x + ny * y + c for nx, ny, c in edges)
            mark = clamp01(0.5 - mark_d) * tile
            alpha = tile + shadow * (1.0 - tile)
            if alpha <= 0.0:
                rows.extend(b"\x00\x00\x00\x00")
                continue
            # Shadow is black, so unpremultiplying only rescales the tile colour.
            colour = [((bg[i] * (1.0 - mark) + MARK[i] * mark) * tile) / alpha for i in range(3)]
            rows.extend(int(round(min(255.0, v))) for v in colour)
            rows.append(int(round(alpha * 255.0)))
    return bytes(rows)


def png(size, raw):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def main(argv):
    if len(argv) != 2 or not argv[1].endswith(".iconset"):
        sys.stderr.write("usage: make_iconset.py <output.iconset>\n")
        return 2
    out = Path(argv[1])
    out.mkdir(parents=True, exist_ok=False)
    rendered = {}
    for name, size in SIZES:
        if size not in rendered:
            rendered[size] = png(size, render(size))
        (out / name).write_bytes(rendered[size])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
