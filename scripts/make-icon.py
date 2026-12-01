"""Generates media/icon.png (256x256, supersampled from 512).

Run with a Python 3 that has Pillow:  py -3 scripts/make-icon.py
"""

import math
import os

from PIL import Image, ImageDraw

S = 512  # supersampled canvas
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "media", "icon.png")

BG = (31, 32, 34, 255)
# A mid-tone outline keeps the dark tile recognisable on both light and dark
# Marketplace pages instead of blending into a #1e1e1e background.
BORDER = (148, 158, 172, 255)
CHIP_IDLE = (58, 61, 65, 255)
CHIP_TYPE = (43, 74, 100, 255)
CHIP_NAME = (14, 99, 156, 255)
ACCENT = (0, 120, 212, 255)
INK = (230, 230, 230, 255)


def rounded(size, radius, fill=None, outline=None, width=1):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(size, radius=radius, fill=fill, outline=outline, width=width)
    return img


def dashed_round_rect(draw, box, radius, color, width=5, dash=22, gap=14):
    x0, y0, x1, y1 = box
    # straight edges
    for (ax, ay, bx, by) in (
        (x0 + radius, y0, x1 - radius, y0),
        (x0 + radius, y1, x1 - radius, y1),
        (x0, y0 + radius, x0, y1 - radius),
        (x1, y0 + radius, x1, y1 - radius),
    ):
        length = math.hypot(bx - ax, by - ay)
        if length == 0:
            continue
        ux, uy = (bx - ax) / length, (by - ay) / length
        pos = 0.0
        while pos < length:
            end = min(pos + dash, length)
            draw.line(
                [(ax + ux * pos, ay + uy * pos), (ax + ux * end, ay + uy * end)],
                fill=color,
                width=width,
            )
            pos = end + gap
    # corners
    for cx, cy, start in (
        (x0 + radius, y0 + radius, 180),
        (x1 - radius, y0 + radius, 270),
        (x1 - radius, y1 - radius, 0),
        (x0 + radius, y1 - radius, 90),
    ):
        span = 90
        pos = 0
        while pos < span:
            end = min(pos + 18, span)
            draw.arc(
                [cx - radius, cy - radius, cx + radius, cy + radius],
                start=start + pos,
                end=start + end,
                fill=color,
                width=width,
            )
            pos = end + 12


def main():
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    canvas.alpha_composite(rounded([8, 8, S - 8, S - 8], 104, fill=BG, outline=BORDER, width=10))

    draw = ImageDraw.Draw(canvas)

    # top row: return type chip + function name chip
    canvas.alpha_composite(rounded([56, 104, 236, 190], 30, fill=CHIP_IDLE, outline=(96, 96, 96, 255), width=5))
    canvas.alpha_composite(rounded([256, 104, 456, 190], 30, fill=CHIP_NAME))

    # bottom: a dashed "group" holding type + name chips
    dashed_round_rect(draw, (48, 222, 464, 392), 36, ACCENT, width=7)

    canvas.alpha_composite(rounded([78, 256, 266, 358], 28, fill=CHIP_TYPE))
    canvas.alpha_composite(rounded([286, 256, 434, 358], 28, fill=CHIP_IDLE, outline=(96, 96, 96, 255), width=5))

    for cy in (290, 307, 324):
        draw.ellipse([98, cy, 112, cy + 14], fill=(160, 160, 160, 255))

    # a small "swap" arrow underneath the group
    draw.rounded_rectangle([196, 412, 316, 468], radius=22, fill=ACCENT)
    draw.polygon([(222, 440), (246, 424), (246, 456)], fill=(255, 255, 255, 255))
    draw.polygon([(290, 440), (266, 424), (266, 456)], fill=(255, 255, 255, 255))

    canvas = canvas.resize((256, 256), Image.LANCZOS)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    canvas.save(OUT, "PNG")
    print("wrote", OUT)


if __name__ == "__main__":
    main()
