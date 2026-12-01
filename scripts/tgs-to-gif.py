#!/usr/bin/env python3
"""Render a Telegram .tgs (gzipped Lottie) sticker to a GIF.

Used by wategram's sticker conversion: the GIF is then turned into an
animated webp by ffmpeg. Needs the python `lottie` package + cairosvg
(pip install --user lottie cairosvg).
Usage: tgs-to-gif.py <in.tgs> <out.gif>
"""
import sys

from lottie.parsers.tgs import parse_tgs
from lottie.exporters.gif import export_gif


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: tgs-to-gif.py <in.tgs> <out.gif>", file=sys.stderr)
        return 2
    anim = parse_tgs(sys.argv[1])
    export_gif(anim, sys.argv[2])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
