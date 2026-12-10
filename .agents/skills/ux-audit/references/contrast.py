"""WCAG contrast and colour-vision check for theme tokens.

Usage: python3 contrast.py tokens.json

tokens.json maps a theme name to its tokens, as computed in the browser (hex colours):
  {"light": {"surface": "#ffffff", "text": {"--foreground": "#18181b"},
             "marks": {"s1": "#2a78d6"}, "series": ["s1", "s2"],
             "pairs": [["--success", "--destructive"]]},
   "dark": {...}}
"text" needs 4.5:1 on the surface (WCAG 1.4.3), "marks" 3:1 (1.4.11). "series" are compared
pairwise under normal vision and deutan, protan and tritan simulation (Machado 2009, severity 1);
any pair under dE 10 is flagged. "pairs" lists meaning pairs (good and bad) that must separate
by lightness too, not hue alone.
"""

import itertools
import json
import math
import sys

M = {
    "deutan": [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
    "protan": [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
    "tritan": [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
}


def rgb(h):
    h = h.lstrip("#")
    return [int(h[i : i + 2], 16) / 255 for i in (0, 2, 4)]


def lin(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def lum(h):
    r, g, b = [lin(c) for c in rgb(h)]
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def ratio(a, b):
    hi, lo = sorted([lum(a), lum(b)], reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def simulate(h, kind):
    v = [lin(c) for c in rgb(h)]
    if kind == "none":
        return v
    return [max(0, min(1, sum(M[kind][i][j] * v[j] for j in range(3)))) for i in range(3)]


def lab(v):
    x = (0.4124 * v[0] + 0.3576 * v[1] + 0.1805 * v[2]) / 0.95047
    y = 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
    z = (0.0193 * v[0] + 0.1192 * v[1] + 0.9505 * v[2]) / 1.08883
    f = lambda t: t ** (1 / 3) if t > 0.008856 else 7.787 * t + 16 / 116
    return (116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z)))


def main(path):
    themes = json.load(open(path))
    failures = 0
    for name, t in themes.items():
        surface = t["surface"]
        colours = {**t.get("text", {}), **t.get("marks", {})}
        print(f"\n== {name} (surface {surface}) ==")
        for group, need in (("text", 4.5), ("marks", 3.0)):
            for key, hex_ in t.get(group, {}).items():
                r = ratio(hex_, surface)
                ok = r >= need
                failures += not ok
                print(f"  {group:5s} {key:16s} {hex_} {r:5.2f}:1 {'OK' if ok else 'FAIL'} (needs {need})")
        series = t.get("series", [])
        for kind in ("none", "deutan", "protan", "tritan"):
            labs = {k: lab(simulate(colours[k], kind)) for k in series}
            close = sorted((math.dist(labs[a], labs[b]), a, b) for a, b in itertools.combinations(series, 2))
            flagged = [f"{a}/{b} dE={d:.1f}" for d, a, b in close if d < 10]
            failures += len(flagged)
            nearest = ", ".join(f"{a}/{b} dE={d:.1f}" for d, a, b in close[:3])
            print(f"  {kind:6s} nearest: {nearest}{'  FLAG ' + '; '.join(flagged) if flagged else ''}")
        for a, b in t.get("pairs", []):
            print(f"  pair {a} vs {b}: luminance contrast {ratio(colours[a], colours[b]):.2f}:1 (under 1.5 separates by hue only)")
    print(f"\n{failures} failure(s)")


if __name__ == "__main__":
    main(sys.argv[1])
