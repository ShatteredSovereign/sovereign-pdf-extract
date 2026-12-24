#!/usr/bin/env python3
"""Render the output of scripts/demo.mjs as an animated terminal GIF.

Usage: node scripts/demo.mjs | python3 scripts/render-demo-gif.py docs/demo.gif
Needs Pillow (pip install pillow). The text is taken from stdin unchanged; only colour and timing are added.
"""
import re
import sys
from PIL import Image, ImageDraw, ImageFont

FONT_PATHS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/dejavu/DejaVuSansMono.ttf",
    "/System/Library/Fonts/Menlo.ttc",
    "C:/Windows/Fonts/consola.ttf",
]
BG, FG, DIM = (13, 17, 23), (201, 209, 217), (125, 133, 144)
GREEN, AMBER, CYAN, RED = (63, 185, 80), (210, 153, 34), (88, 166, 255), (248, 81, 73)
FONT_SIZE, PAD, LINE_H = 15, 18, 20


def load_font():
    for path in FONT_PATHS:
        try:
            return ImageFont.truetype(path, FONT_SIZE)
        except OSError:
            continue
    sys.exit("No monospace TrueType font found; edit FONT_PATHS.")


TOKEN = re.compile(
    r"(\bmatch\b|MISMATCH|\b\d+/\d+ cases match|review_required|review_recommended|\bclean\b|fidelityScore \d+|hidden(?=  )|\d+ network attempts|budget_exceeded|invisible_text|ocr_low_confidence\w*)"
)


def token_colour(part):
    if part in ("review_required", "budget_exceeded"):
        return RED
    if part in ("review_recommended", "hidden") or part.startswith(("invisible_text", "ocr_low_confidence")):
        return AMBER
    if part == "clean" or part == "match" or "cases match" in part or part.endswith("network attempts"):
        return GREEN
    if part.startswith("fidelityScore"):
        return CYAN
    return FG


def colour_runs(line):
    """Split a line into (text, colour) runs."""
    if line.startswith("$ "):
        return [("$ ", GREEN), (line[2:], FG)]
    if line.startswith(("Tier ", "Hostile", "Fixture ", "Rotated", "Benchmark", "Update ", "Conformance ")):
        return [(line, CYAN)]
    if line.startswith("All inputs"):
        return [(line, DIM)]
    return [(part, token_colour(part)) for part in re.split(TOKEN, line) if part]


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "demo.gif"
    lines = sys.stdin.read().rstrip("\n").split("\n")
    font = load_font()
    cols = max(len(l) for l in lines) + 2
    char_w = font.getlength("M")
    width = int(PAD * 2 + cols * char_w)
    height = PAD * 2 + LINE_H * len(lines)

    def frame(shown, cursor_line=None, cursor_col=0):
        img = Image.new("RGB", (width, height), BG)
        d = ImageDraw.Draw(img)
        for i, line in enumerate(shown):
            x = PAD
            for text, colour in colour_runs(line):
                d.text((x, PAD + i * LINE_H), text, font=font, fill=colour)
                x += font.getlength(text)
        if cursor_line is not None:
            cx = PAD + cursor_col * char_w
            d.rectangle([cx, PAD + cursor_line * LINE_H + 2, cx + char_w * 0.6, PAD + cursor_line * LINE_H + LINE_H - 2], fill=FG)
        return img

    frames, durations = [], []
    cmd = lines[0]
    for n in range(0, len(cmd) + 1, 2):
        frames.append(frame([cmd[:n]], 0, n))
        durations.append(60)
    durations[-1] = 500
    for i in range(1, len(lines)):
        frames.append(frame(lines[: i + 1]))
        blank = lines[i].strip() == ""
        durations.append(120 if blank else 330)
    durations[-1] = 5000
    pal = [f.convert("P", palette=Image.ADAPTIVE, colors=48, dither=Image.Dither.NONE) for f in frames]
    pal[0].save(out, save_all=True, append_images=pal[1:], duration=durations, loop=0, optimize=True, disposal=1)
    print(f"wrote {out}: {len(frames)} frames, {width}x{height}")


main()
