"""Generate the synthetic input images used for legacy-parity fixtures.

Deterministic: re-running produces identical pixels. Requires Pillow and
ImageMagick (`convert`) for the formats Pillow cannot write.

    python3 tools/make_fixtures.py fixtures/inputs
"""
import math
import os
import random
import subprocess
import sys

from PIL import Image, ImageDraw

out = sys.argv[1]
os.makedirs(out, exist_ok=True)


def p(name):
    return os.path.join(out, name)


def tricolor_triangle(w, h):
    im = Image.new("RGB", (w, h), (255, 255, 255))
    d = ImageDraw.Draw(im)
    d.rectangle([0, h // 2, w, h], fill=(215, 20, 26))
    d.polygon([(0, 0), (w // 2, h // 2), (0, h)], fill=(17, 69, 126))
    return im


def stripes_vertical(w, h):
    im = Image.new("RGB", (w, h))
    d = ImageDraw.Draw(im)
    cols = [(0, 146, 70), (255, 255, 255), (206, 43, 55)]
    for i, c in enumerate(cols):
        d.rectangle([i * w // 3, 0, (i + 1) * w // 3, h], fill=c)
    d.line([(0, 0), (w, h)], fill=(20, 20, 20), width=max(1, w // 40))
    return im


def cross(size):
    im = Image.new("RGB", (size, size), (218, 41, 28))
    d = ImageDraw.Draw(im)
    a, b = size * 6 // 32, size * 26 // 32
    t0, t1 = size * 13 // 32, size * 19 // 32
    d.rectangle([a, t0, b, t1], fill=(255, 255, 255))
    d.rectangle([t0, a, t1, b], fill=(255, 255, 255))
    return im


def emblem(w, h, cx=None):
    im = Image.new("RGB", (w, h), (0, 56, 147))
    d = ImageDraw.Draw(im)
    cx = h // 2 if cx is None else cx
    cy = h // 2
    for r in range(h // 2 - 2, 0, -3):
        col = (255, 206, 0) if (r // 3) % 2 else (200, 16, 46)
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=col, width=1)
    pts = []
    for i in range(10):
        ang = -math.pi / 2 + i * math.pi / 5
        rr = h * 0.18 if i % 2 == 0 else h * 0.07
        pts.append((cx + rr * math.cos(ang), cy + rr * math.sin(ang)))
    d.polygon(pts, fill=(255, 255, 255))
    for x in range(w // 2, w, 4):
        d.line([(x, 0), (x - h // 2, h)], fill=(255, 255, 255), width=1)
    return im


def noise(w, h, seed):
    rnd = random.Random(seed)
    im = Image.new("RGB", (w, h))
    im.putdata([(rnd.randrange(256), rnd.randrange(256), rnd.randrange(256)) for _ in range(w * h)])
    return im


# --- 8-bit truecolor PNGs (Go: *image.RGBA) ---
tricolor_triangle(1200, 800).save(p("triangle-1200x800.png"))
stripes_vertical(300, 500).save(p("portrait-300x500.png"))
cross(256).save(p("square-256.png"))
emblem(301, 157).save(p("emblem-odd-301x157.png"))
emblem(640, 427, cx=120).save(p("emblem-left-640x427.png"))
tricolor_triangle(29, 15).save(p("small-29x15.png"))
tricolor_triangle(15, 9).save(p("small-15x9.png"))

# --- tiny inputs (no resize; exercises original centering) ---
noise(10, 6, 1).save(p("tiny-10x6.png"))
noise(13, 13, 2).save(p("tiny-13x13.png"))
noise(3, 2, 3).save(p("tiny-3x2.png"))
noise(1, 1, 4).save(p("tiny-1x1.png"))
noise(14, 20, 5).save(p("exact-14x20.png"))
noise(20, 14, 6).save(p("exact-20x14.png"))
noise(7, 30, 7).save(p("tiny-portrait-7x30.png"))

# --- alpha (Go: *image.NRGBA) ---
im = Image.new("RGBA", (400, 240))
px = im.load()
for y in range(240):
    for x in range(400):
        a = int(255 * x / 399)
        if (x - 200) ** 2 + (y - 120) ** 2 < 60 ** 2:
            a = 0 if (x + y) % 7 else 128
        px[x, y] = ((x * 7) % 256, (y * 5) % 256, (x * y) % 256, a)
im.save(p("alpha-400x240.png"))
tri = tricolor_triangle(90, 60).convert("RGBA")
tri.putalpha(Image.linear_gradient("L").resize((90, 60)))
tri.save(p("alpha-gradient-90x60.png"))

# --- palette PNGs (Go: *image.Paletted) ---
emblem(360, 240).quantize(colors=4).save(p("palette2-360x240.png"))
pal = Image.new("P", (99, 66))
pal.putpalette([0, 0, 0, 255, 255, 0])
d = ImageDraw.Draw(pal)
d.polygon([(0, 0), (99, 66), (0, 66)], fill=1)
pal.save(p("palette1-99x66.png"), bits=1)
pt = Image.blend(emblem(240, 160), noise(240, 160, 10), 0.3).quantize(colors=200)
pt.save(p("palette8-trns-240x160.png"), transparency=bytes(range(0, 256, 3))[:200])

# --- grayscale variants ---
emblem(200, 120).convert("L").save(p("gray8-200x120.png"))
emblem(200, 120).convert("L").save(p("gray8-trns-200x120.png"), transparency=0)
la = emblem(160, 100).convert("LA")
la.putalpha(Image.linear_gradient("L").rotate(90).resize((160, 100)))
la.save(p("gray-alpha-160x100.png"))
tricolor_triangle(150, 100).save(p("rgb-trns-150x100.png"), transparency=(255, 255, 255))

# --- 16-bit and interlaced (via ImageMagick) ---
def magick(*args):
    subprocess.run(["convert", *args], check=True)

def png16(path, w, h, channels, fn):
    """Minimal 16-bit PNG writer (Pillow cannot write 16-bit RGB/RGBA)."""
    import struct
    import zlib
    ctype = {1: 0, 3: 2, 4: 6}[channels]
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            for v in fn(x, y):
                raw += struct.pack(">H", v)
    def chunk(t, data):
        c = struct.pack(">I", len(data)) + t + data
        return c + struct.pack(">I", zlib.crc32(t + data) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 16, ctype, 0, 0, 0)))
        f.write(chunk(b"IDAT", zlib.compress(bytes(raw), 9)))
        f.write(chunk(b"IEND", b""))

png16(p("rgb16-301x157.png"), 301, 157, 3,
      lambda x, y: ((x * 217 + y * 13) % 65536, (y * 419) % 65536, ((x - 150) ** 2 + (y - 78) ** 2) * 3 % 65536))
png16(p("rgba16-90x60.png"), 90, 60, 4,
      lambda x, y: ((x * 727) % 65536, (y * 1091) % 65536, 40000, min(65535, x * 737 + 13)))
png16(p("gray16-200x120.png"), 200, 120, 1,
      lambda x, y: ((x * 331 + y * 97 + (x * y) % 257) % 65536,))
magick(p("triangle-1200x800.png"), "-resize", "300x200", "-define", "png:color-type=2", "-interlace", "PNG", p("interlaced-300x200.png"))
magick(p("alpha-400x240.png"), "-define", "png:color-type=6", "-interlace", "PNG", p("interlaced-alpha-400x240.png"))
emblem(99, 66).quantize(colors=16).save(p("palette-emblem-99x66.png"))

# --- JPEGs (Go: *image.YCbCr / *image.Gray) ---
tricolor_triangle(1200, 800).save(p("jpeg420-1200x800.jpg"), quality=90, subsampling=2)
emblem(301, 157).save(p("jpeg420-odd-301x157.jpg"), quality=92, subsampling=2)
emblem(640, 427, cx=120).save(p("jpeg444-640x427.jpg"), quality=95, subsampling=0)
stripes_vertical(300, 500).save(p("jpeg422-300x500.jpg"), quality=88, subsampling=1)
emblem(200, 120).convert("L").save(p("jpeg-gray-200x120.jpg"), quality=90)
tricolor_triangle(600, 400).save(p("jpeg-progressive-600x400.jpg"), quality=85, progressive=True)
noise(12, 8, 8).save(p("jpeg-tiny-12x8.jpg"), quality=90, subsampling=2)
noise(17, 31, 9).save(p("jpeg420-odd-17x31.jpg"), quality=90, subsampling=2)
