"""Generate the Tauri app icon set from code — no binary assets checked in.

Rounded square, accent→violet gradient, white pulse waveform.
Run: python scripts/gen-icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
OUT.mkdir(parents=True, exist_ok=True)

TOP = (91, 140, 255)
BOTTOM = (139, 92, 246)

# normalised heartbeat polyline (x, y) in 0..1 space
PULSE = [
    (0.13, 0.52),
    (0.31, 0.52),
    (0.39, 0.31),
    (0.49, 0.71),
    (0.59, 0.43),
    (0.67, 0.52),
    (0.87, 0.52),
]


def render(size: int) -> Image.Image:
    ss = 4  # supersample factor
    s = size * ss
    canvas = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # vertical gradient
    grad = Image.new("RGB", (1, s))
    for y in range(s):
        t = y / max(1, s - 1)
        grad.putpixel(
            (0, y),
            (
                round(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
                round(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
                round(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
            ),
        )
    grad = grad.resize((s, s))

    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, s - 1, s - 1], radius=round(s * 0.23), fill=255
    )
    canvas.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(canvas)
    pts = [(x * s, y * s) for x, y in PULSE]
    d.line(pts, fill=(255, 255, 255, 255), width=max(2, round(s * 0.058)), joint="curve")
    for x, y in pts:  # round caps
        r = s * 0.029
        d.ellipse([x - r, y - r, x + r, y + r], fill=(255, 255, 255, 255))

    return canvas.resize((size, size), Image.LANCZOS)


targets = {
    "32x32.png": 32,
    "128x128.png": 128,
    "128x128@2x.png": 256,
    "icon.png": 512,
    "Square150x150Logo.png": 150,
    "Square44x44Logo.png": 44,
    "StoreLogo.png": 50,
}

for name, px in targets.items():
    render(px).save(OUT / name)
    print("wrote", name, px)

ico_sizes = [16, 24, 32, 48, 64, 128, 256]
base = render(256)
base.save(OUT / "icon.ico", sizes=[(n, n) for n in ico_sizes])
print("wrote icon.ico", ico_sizes)
