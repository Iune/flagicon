import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ImageFormatError, decodeImage, generateIcons } from '../src/engine';
import { composeIcon, cropSquare, premultipliedToStraight, renderIcon } from '../src/engine/compose';
import { CLIP_MASK, STROKE_SPANS } from '../src/engine/geometry';
import { dx, dy, newImage, newImage16, rect, subImage } from '../src/engine/goimage';
import { decodePng, encodePngRGBA } from '../src/engine/png';
import { resize, thumbnail } from '../src/engine/resize';

const fixture = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'inputs', name)));
const solid = (w: number, h: number, rgba: number[]) => {
  const m = newImage('RGBA', w, h);
  for (let i = 0; i < w * h; i++) m.pix.set(rgba, i * 4);
  return m;
};

describe('crop', () => {
  it('center crop uses integer halves, release build drops a pixel on odd sides', () => {
    const m = newImage('RGBA', 15, 9);
    expect(cropSquare(m, 'center', 'release').rect).toEqual(rect(3, 0, 11, 8));
    expect(cropSquare(m, 'center', 'go1.26').rect).toEqual(rect(3, 0, 12, 9));
    const even = newImage('RGBA', 1200, 800);
    expect(cropSquare(even, 'center', 'release').rect).toEqual(rect(200, 0, 1000, 800));
    expect(cropSquare(even, 'center', 'go1.26').rect).toEqual(rect(200, 0, 1000, 800));
  });

  it('left crop anchors at the top-left, including portrait sources', () => {
    expect(cropSquare(newImage('RGBA', 301, 157), 'left').rect).toEqual(rect(0, 0, 157, 157));
    expect(cropSquare(newImage('RGBA', 300, 500), 'left').rect).toEqual(rect(0, 0, 300, 300));
    expect(cropSquare(newImage('RGBA', 300, 500), 'center').rect).toEqual(rect(0, 100, 300, 400));
  });

  it('leaves square images untouched', () => {
    const m = newImage('RGBA', 64, 64);
    expect(cropSquare(m, 'center')).toBe(m);
  });
});

describe('resize', () => {
  it('thumbnail never upscales and keeps aspect ratio', () => {
    const tiny = newImage('RGBA', 10, 6);
    expect(thumbnail(14, 14, tiny)).toBe(tiny);
    expect(thumbnail(14, 14, newImage('RGBA', 140, 140)).rect).toEqual(rect(0, 0, 14, 14));
    expect(thumbnail(14, 14, newImage('RGBA', 100, 50)).rect).toEqual(rect(0, 0, 14, 7));
  });

  it('keeps flat colors exact for each image type', () => {
    const r = resize(14, 14, solid(100, 100, [200, 100, 50, 255]));
    expect(r.kind).toBe('RGBA');
    expect(Array.from((r as { pix: Uint8Array }).pix.slice(0, 4))).toEqual([200, 100, 50, 255]);
    const g16 = newImage16('Gray16', 50, 50);
    g16.pix.fill(40000);
    const r16 = resize(14, 14, g16) as { pix: Uint16Array };
    expect(r16.pix[0]).toBe(40000);
  });

  it('premultiplies NRGBA sources before filtering (8-bit truncation)', () => {
    const m = newImage('NRGBA', 28, 28);
    for (let i = 0; i < 28 * 28; i++) m.pix.set([255, 255, 255, 128], i * 4);
    const r = resize(14, 14, m) as { kind: string; pix: Uint8Array };
    expect(r.kind).toBe('RGBA');
    expect(Array.from(r.pix.slice(0, 4))).toEqual([128, 128, 128, 128]);
  });

  it('reads sub-images relative to their own origin', () => {
    const m = newImage('RGBA', 40, 20);
    for (let y = 0; y < 20; y++) for (let x = 0; x < 40; x++) m.pix.set(x < 20 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * 40 + x) * 4);
    const right = subImage(m, rect(20, 0, 40, 20));
    expect(dx(right.rect)).toBe(20);
    const r = resize(14, 14, right) as { pix: Uint8Array };
    expect(r.pix[0]).toBe(255);
  });
});

describe('circle geometry', () => {
  it('clip mask is fully transparent in the corners and opaque in the middle', () => {
    expect(CLIP_MASK.length).toBe(196);
    for (const [x, y] of [[0, 0], [13, 0], [0, 13], [13, 13]]) expect(CLIP_MASK[y * 14 + x]).toBe(0);
    expect(CLIP_MASK[7 * 14 + 7]).toBe(255);
    expect(CLIP_MASK[0 * 14 + 6]).toBeGreaterThan(200);
  });

  it('stroke spans stay inside the canvas rows', () => {
    for (const [y, x0, x1, a] of STROKE_SPANS) {
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(14);
      expect(x1).toBeGreaterThan(x0);
      expect(a).toBeLessThanOrEqual(0xffff);
    }
  });
});

describe('compositing', () => {
  it('a fully transparent source leaves only the #808080 ring', () => {
    const icon = renderIcon(newImage('NRGBA', 30, 30), 'center');
    for (let i = 0; i < 196; i++) {
      const [r, g, b, a] = icon.slice(i * 4, i * 4 + 4);
      if (a === 0) continue;
      expect(r).toBe(g);
      expect(g).toBe(b);
      // Straight-alpha conversion loses precision at low coverage, as in Go.
      if (a >= 128) expect(Math.abs(r - 0x80)).toBeLessThanOrEqual(1);
    }
    expect(icon[(7 * 14 + 7) * 4 + 3]).toBe(0); // interior untouched
    expect(icon[(0 * 14 + 7) * 4 + 3]).toBeGreaterThan(200); // ring at the top edge
  });

  it('an opaque source is drawn through the clip, with the ring on top', () => {
    const pix = composeIcon(solid(14, 14, [255, 0, 0, 255]));
    const center = (7 * 14 + 7) * 4;
    expect(Array.from(pix.slice(center, center + 4))).toEqual([255, 0, 0, 255]);
    expect(pix[3]).toBe(0); // corner clipped
    const edge = (7 * 14 + 0) * 4;
    expect(pix[edge + 1]).toBe(pix[edge + 2]); // ring is grey over red
  });

  it('converts premultiplied pixels to straight alpha like Go’s PNG encoder', () => {
    expect(Array.from(premultipliedToStraight(new Uint8Array([64, 32, 0, 128])))).toEqual([127, 63, 0, 128]);
    expect(Array.from(premultipliedToStraight(new Uint8Array([9, 9, 9, 0])))).toEqual([0, 0, 0, 0]);
  });
});

describe('encoding and pipeline', () => {
  it('round-trips the encoded PNG', () => {
    const set = generateIcons(fixture('triangle-1200x800.png'));
    const back = decodePng(set.center.png);
    expect(back.kind).toBe('NRGBA');
    expect(dx(back.rect)).toBe(14);
    expect(dy(back.rect)).toBe(14);
    expect(Array.from((back as { pix: Uint8Array }).pix)).toEqual(Array.from(set.center.rgba));
    expect(set.width).toBe(1200);
    expect(set.height).toBe(800);
    expect(set.square).toBe(false);
  });

  it('reports square sources', () => {
    expect(generateIcons(fixture('square-256.png')).square).toBe(true);
  });

  it('encodes a valid PNG signature and chunks', () => {
    const png = encodePngRGBA(new Uint8Array(14 * 14 * 4), 14, 14);
    expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});

describe('invalid input', () => {
  it('rejects unsupported formats', () => {
    expect(() => decodeImage(new TextEncoder().encode('GIF89a....'))).toThrow(ImageFormatError);
    expect(() => decodeImage(new Uint8Array())).toThrow(ImageFormatError);
  });

  it('rejects truncated or corrupt files', () => {
    const png = fixture('square-256.png');
    expect(() => decodeImage(png.slice(0, 60))).toThrow(ImageFormatError);
    const jpg = fixture('jpeg420-1200x800.jpg');
    expect(() => decodeImage(jpg.slice(0, 400))).toThrow(ImageFormatError);
    const bad = png.slice();
    bad[40] ^= 0xff; // break a CRC
    expect(() => decodeImage(bad)).toThrow(ImageFormatError);
  });
});
