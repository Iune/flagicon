/**
 * Minimal models of the Go `image` types that the legacy pipeline produces.
 *
 * The legacy tool's output depends on the concrete Go image type of the decoded
 * source (nfnt/resize has a separate code path, with different rounding, for
 * each one), so the engine keeps that type information instead of normalizing
 * everything to 8-bit RGBA.
 *
 * Every image carries a Go-style rectangle plus a base offset into its pixel
 * buffer, so `subImage` shares memory exactly like Go's SubImage does.
 */

export interface Rect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const rect = (minX: number, minY: number, maxX: number, maxY: number): Rect => ({
  minX,
  minY,
  maxX,
  maxY,
});
export const dx = (r: Rect) => r.maxX - r.minX;
export const dy = (r: Rect) => r.maxY - r.minY;

/** 8-bit, 4 channels. RGBA is alpha-premultiplied, NRGBA is not. */
export interface Img8x4 {
  kind: 'RGBA' | 'NRGBA';
  rect: Rect;
  pix: Uint8Array;
  off: number;
  stride: number;
}

/** 16-bit, 4 channels (values, not bytes). */
export interface Img16x4 {
  kind: 'RGBA64' | 'NRGBA64';
  rect: Rect;
  pix: Uint16Array;
  off: number;
  stride: number;
}

export interface ImgGray {
  kind: 'Gray';
  rect: Rect;
  pix: Uint8Array;
  off: number;
  stride: number;
}

export interface ImgGray16 {
  kind: 'Gray16';
  rect: Rect;
  pix: Uint16Array;
  off: number;
  stride: number;
}

/** Palette entries are stored as their Go `Color.RGBA()` result (16-bit, premultiplied). */
export interface ImgPaletted {
  kind: 'Paletted';
  rect: Rect;
  pix: Uint8Array;
  off: number;
  stride: number;
  palette: Uint32Array; // 4 entries per color
}

export interface ImgCMYK {
  kind: 'CMYK';
  rect: Rect;
  pix: Uint8Array;
  off: number;
  stride: number;
}

export type SubsampleRatio = '444' | '422' | '420' | '440' | '411' | '410';

export interface ImgYCbCr {
  kind: 'YCbCr';
  rect: Rect;
  y: Uint8Array;
  cb: Uint8Array;
  cr: Uint8Array;
  yOff: number;
  cOff: number;
  yStride: number;
  cStride: number;
  ratio: SubsampleRatio;
}

export type GoImage = Img8x4 | Img16x4 | ImgGray | ImgGray16 | ImgPaletted | ImgCMYK | ImgYCbCr;

const bpp: Record<string, number> = {
  RGBA: 4,
  NRGBA: 4,
  RGBA64: 4,
  NRGBA64: 4,
  Gray: 1,
  Gray16: 1,
  Paletted: 1,
  CMYK: 4,
};

type Kind8Map = { RGBA: Img8x4; NRGBA: Img8x4; Gray: ImgGray; CMYK: ImgCMYK };
type Kind16Map = { RGBA64: Img16x4; NRGBA64: Img16x4; Gray16: ImgGray16 };

export function newImage<K extends keyof Kind8Map>(kind: K, w: number, h: number): Kind8Map[K] {
  const n = bpp[kind];
  return { kind, rect: rect(0, 0, w, h), pix: new Uint8Array(w * h * n), off: 0, stride: w * n } as never;
}

export function newImage16<K extends keyof Kind16Map>(kind: K, w: number, h: number): Kind16Map[K] {
  const n = bpp[kind];
  return { kind, rect: rect(0, 0, w, h), pix: new Uint16Array(w * h * n), off: 0, stride: w * n } as never;
}

/** Go's image.YCbCrSubsampleRatio chroma rectangle math (image.NewYCbCr). */
export function newYCbCr(r: Rect, ratio: SubsampleRatio): ImgYCbCr {
  const w = dx(r);
  const h = dy(r);
  let cw: number;
  let ch: number;
  switch (ratio) {
    case '422':
      cw = (r.maxX + 1 >> 1) - (r.minX >> 1);
      ch = h;
      break;
    case '420':
      cw = (r.maxX + 1 >> 1) - (r.minX >> 1);
      ch = (r.maxY + 1 >> 1) - (r.minY >> 1);
      break;
    case '440':
      cw = w;
      ch = (r.maxY + 1 >> 1) - (r.minY >> 1);
      break;
    case '411':
      cw = (r.maxX + 3 >> 2) - (r.minX >> 2);
      ch = h;
      break;
    case '410':
      cw = (r.maxX + 3 >> 2) - (r.minX >> 2);
      ch = (r.maxY + 1 >> 1) - (r.minY >> 1);
      break;
    default:
      cw = w;
      ch = h;
  }
  return {
    kind: 'YCbCr',
    rect: r,
    y: new Uint8Array(w * h),
    cb: new Uint8Array(cw * ch),
    cr: new Uint8Array(cw * ch),
    yOff: 0,
    cOff: 0,
    yStride: w,
    cStride: cw,
    ratio,
  };
}

/** Go's (*YCbCr).COffset relative to the start of the chroma slice. */
export function cOffset(m: ImgYCbCr, x: number, y: number): number {
  const r = m.rect;
  switch (m.ratio) {
    case '422':
      return (y - r.minY) * m.cStride + ((x >> 1) - (r.minX >> 1));
    case '420':
      return ((y >> 1) - (r.minY >> 1)) * m.cStride + ((x >> 1) - (r.minX >> 1));
    case '440':
      return ((y >> 1) - (r.minY >> 1)) * m.cStride + (x - r.minX);
    case '411':
      return (y - r.minY) * m.cStride + ((x >> 2) - (r.minX >> 2));
    case '410':
      return ((y >> 1) - (r.minY >> 1)) * m.cStride + ((x >> 2) - (r.minX >> 2));
    default:
      return (y - r.minY) * m.cStride + (x - r.minX);
  }
}

export function pixOffset(m: Exclude<GoImage, ImgYCbCr>, x: number, y: number): number {
  return m.off + (y - m.rect.minY) * m.stride + (x - m.rect.minX) * bpp[m.kind];
}

function intersect(a: Rect, b: Rect): Rect {
  const r = rect(
    Math.max(a.minX, b.minX),
    Math.max(a.minY, b.minY),
    Math.min(a.maxX, b.maxX),
    Math.min(a.maxY, b.maxY),
  );
  return r.minX >= r.maxX || r.minY >= r.maxY ? rect(0, 0, 0, 0) : r;
}

/** Go's SubImage: shares pixels, keeps absolute coordinates. */
export function subImage(m: GoImage, r0: Rect): GoImage {
  const r = intersect(r0, m.rect);
  if (dx(r) === 0) return { ...m, rect: r } as GoImage;
  if (m.kind === 'YCbCr') {
    const yOff = m.yOff + (r.minY - m.rect.minY) * m.yStride + (r.minX - m.rect.minX);
    const cOff = m.cOff + cOffset(m, r.minX, r.minY);
    return { ...m, rect: r, yOff, cOff };
  }
  return { ...m, rect: r, off: pixOffset(m, r.minX, r.minY) } as GoImage;
}

/** Go's opaque-check fallback is not needed: we only need Color.RGBA(). */

/** color.YCbCr.RGBA() */
export function ycbcrToRGBA16(Y: number, Cb: number, Cr: number, out: Uint32Array | number[], o = 0): void {
  const yy1 = Y * 0x10101;
  const cb1 = Cb - 128;
  const cr1 = Cr - 128;
  out[o] = clampYcc(yy1 + 91881 * cr1);
  out[o + 1] = clampYcc(yy1 - 22554 * cb1 - 46802 * cr1);
  out[o + 2] = clampYcc(yy1 + 116130 * cb1);
  out[o + 3] = 0xffff;
}

function clampYcc(v: number): number {
  // Go: if uint32(v)&0xff000000 == 0 { v >>= 8 } else { v = ^(v >> 31) & 0xffff }
  if ((v & 0xff000000) === 0) return v >> 8;
  return ~(v >> 31) & 0xffff;
}

/**
 * Go's `m.At(x, y).RGBA()` — 16-bit alpha-premultiplied components.
 * Out-of-bounds reads return transparent black, as Go does.
 */
export function at(m: GoImage, x: number, y: number, out: Uint32Array): Uint32Array {
  const r = m.rect;
  if (x < r.minX || y < r.minY || x >= r.maxX || y >= r.maxY) {
    if (m.kind === 'YCbCr') ycbcrToRGBA16(0, 0, 0, out); // color.YCbCr{} is opaque
    else out.fill(0);
    return out;
  }
  switch (m.kind) {
    case 'RGBA': {
      const i = pixOffset(m, x, y);
      out[0] = m.pix[i] * 0x101;
      out[1] = m.pix[i + 1] * 0x101;
      out[2] = m.pix[i + 2] * 0x101;
      out[3] = m.pix[i + 3] * 0x101;
      return out;
    }
    case 'NRGBA': {
      const i = pixOffset(m, x, y);
      const a = m.pix[i + 3] * 0x101;
      out[0] = Math.floor((m.pix[i] * 0x101 * a) / 0xffff);
      out[1] = Math.floor((m.pix[i + 1] * 0x101 * a) / 0xffff);
      out[2] = Math.floor((m.pix[i + 2] * 0x101 * a) / 0xffff);
      out[3] = a;
      return out;
    }
    case 'RGBA64': {
      const i = pixOffset(m, x, y);
      out[0] = m.pix[i];
      out[1] = m.pix[i + 1];
      out[2] = m.pix[i + 2];
      out[3] = m.pix[i + 3];
      return out;
    }
    case 'NRGBA64': {
      const i = pixOffset(m, x, y);
      const a = m.pix[i + 3];
      out[0] = Math.floor((m.pix[i] * a) / 0xffff);
      out[1] = Math.floor((m.pix[i + 1] * a) / 0xffff);
      out[2] = Math.floor((m.pix[i + 2] * a) / 0xffff);
      out[3] = a;
      return out;
    }
    case 'Gray': {
      const v = m.pix[pixOffset(m, x, y)] * 0x101;
      out[0] = out[1] = out[2] = v;
      out[3] = 0xffff;
      return out;
    }
    case 'Gray16': {
      const v = m.pix[pixOffset(m, x, y)];
      out[0] = out[1] = out[2] = v;
      out[3] = 0xffff;
      return out;
    }
    case 'Paletted': {
      const p = m.pix[pixOffset(m, x, y)] * 4;
      out[0] = m.palette[p];
      out[1] = m.palette[p + 1];
      out[2] = m.palette[p + 2];
      out[3] = m.palette[p + 3];
      return out;
    }
    case 'CMYK': {
      const i = pixOffset(m, x, y);
      const w = 0xffff - m.pix[i + 3] * 0x101;
      out[0] = Math.floor(((0xffff - m.pix[i] * 0x101) * w) / 0xffff);
      out[1] = Math.floor(((0xffff - m.pix[i + 1] * 0x101) * w) / 0xffff);
      out[2] = Math.floor(((0xffff - m.pix[i + 2] * 0x101) * w) / 0xffff);
      out[3] = 0xffff;
      return out;
    }
    case 'YCbCr': {
      const yi = m.yOff + (y - r.minY) * m.yStride + (x - r.minX);
      const ci = m.cOff + cOffset(m, x, y);
      ycbcrToRGBA16(m.y[yi], m.cb[ci], m.cr[ci], out);
      return out;
    }
  }
}
