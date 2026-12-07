/**
 * PNG decoding into the same Go image types that Go's image/png produces
 * (gg.LoadImage -> image.Decode), and a small RGBA PNG encoder for output.
 *
 * The decode logic follows Go's image/png reader (Copyright 2009 The Go Authors,
 * BSD-style license, see LICENSES/go.txt). Inflate uses fflate.
 */
import { unzlibSync, zlibSync } from 'fflate';
import { type GoImage, newImage, newImage16 } from './goimage';

export class ImageFormatError extends Error {}

/** Refuse sources above this many pixels so a huge file can't exhaust memory in the browser. */
export const MAX_PIXELS = 64_000_000;

export function checkSize(width: number, height: number): void {
  if (width * height > MAX_PIXELS) {
    throw new ImageFormatError(`Image is too large (${width} × ${height}). The limit is 64 megapixels.`);
  }
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(b: Uint8Array): boolean {
  return b.length >= 8 && SIGNATURE.every((v, i) => b[i] === v);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

// Adam7 interlacing passes: xOffset, yOffset, xFactor, yFactor.
const INTERLACING = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

type ColorType = 0 | 2 | 3 | 4 | 6;

interface Header {
  width: number;
  height: number;
  depth: number;
  colorType: ColorType;
  interlace: number;
}

export function decodePng(bytes: Uint8Array): GoImage {
  if (!isPng(bytes)) throw new ImageFormatError('not a PNG file');
  let pos = 8;
  let header: Header | undefined;
  let palette: Uint32Array | undefined; // Go Color.RGBA() per entry, padded to 256 with opaque black
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let sawIEND = false;
  while (pos + 12 <= bytes.length) {
    const length = u32(bytes, pos);
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new ImageFormatError('truncated PNG');
    if (crc32(bytes, pos + 4, dataEnd) !== u32(bytes, dataEnd)) throw new ImageFormatError('invalid PNG checksum');
    const data = bytes.subarray(dataStart, dataEnd);
    pos = dataEnd + 4;
    if (type === 'IHDR') {
      header = parseHeader(data);
    } else if (type === 'PLTE') {
      if (!header) throw new ImageFormatError('chunk out of order');
      if (header.colorType === 3) {
        const np = length / 3;
        if (length % 3 !== 0 || np <= 0 || np > 256 || np > 1 << header.depth) {
          throw new ImageFormatError('bad PLTE length');
        }
        palette = new Uint32Array(256 * 4);
        for (let i = 0; i < 256; i++) {
          const [r, g, b] = i < np ? [data[3 * i], data[3 * i + 1], data[3 * i + 2]] : [0, 0, 0];
          palette.set([r * 0x101, g * 0x101, b * 0x101, 0xffff], i * 4);
        }
      }
    } else if (type === 'tRNS') {
      if (!header) throw new ImageFormatError('chunk out of order');
      trns = data.slice();
      if (header.colorType === 3) {
        if (!palette) throw new ImageFormatError('chunk out of order');
        for (let i = 0; i < trns.length; i++) {
          // color.NRGBA{r, g, b, a}.RGBA()
          const a = trns[i] * 0x101;
          for (let c = 0; c < 3; c++) {
            const v = Math.floor((palette[i * 4 + c] * a) / 0xffff);
            palette[i * 4 + c] = v;
          }
          palette[i * 4 + 3] = a;
        }
      }
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIEND = true;
      break;
    }
  }
  if (!header) throw new ImageFormatError('missing PNG header');
  if (header.colorType === 3 && !palette) throw new ImageFormatError('missing palette');
  if (idat.length === 0) throw new ImageFormatError('missing image data');
  void sawIEND;

  const total = idat.reduce((n, c) => n + c.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const c of idat) {
    z.set(c, o);
    o += c.length;
  }
  let raw: Uint8Array;
  try {
    raw = unzlibSync(z);
  } catch {
    throw new ImageFormatError('corrupt PNG image data');
  }
  return buildImage(header, raw, palette, trns);
}

function parseHeader(d: Uint8Array): Header {
  if (d.length !== 13) throw new ImageFormatError('bad IHDR length');
  const width = u32(d, 0);
  const height = u32(d, 4);
  const depth = d[8];
  const colorType = d[9] as ColorType;
  if (d[10] !== 0 || d[11] !== 0) throw new ImageFormatError('unsupported PNG compression or filter');
  if (d[12] > 1) throw new ImageFormatError('invalid interlace method');
  if (width <= 0 || height <= 0 || width > 0x7fffffff || height > 0x7fffffff) {
    throw new ImageFormatError('non-positive dimension');
  }
  checkSize(width, height);
  const valid: Record<number, number[]> = { 1: [0, 3], 2: [0, 3], 4: [0, 3], 8: [0, 2, 3, 4, 6], 16: [0, 2, 4, 6] };
  if (!valid[depth]?.includes(colorType)) throw new ImageFormatError(`unsupported bit depth ${depth}, color type ${colorType}`);
  return { width, height, depth, colorType, interlace: d[12] };
}

const channelsOf: Record<ColorType, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Unfilters one (sub)image's scanlines starting at `pos`; returns rows and the new position. */
function unfilter(raw: Uint8Array, pos: number, w: number, h: number, h0: Header): { rows: Uint8Array[]; pos: number } {
  const bitsPP = h0.depth * channelsOf[h0.colorType];
  const bytesPP = Math.ceil(bitsPP / 8);
  const rowSize = Math.ceil((bitsPP * w) / 8);
  const rows: Uint8Array[] = [];
  let prev = new Uint8Array(rowSize);
  for (let y = 0; y < h; y++) {
    if (pos + 1 + rowSize > raw.length) throw new ImageFormatError('not enough pixel data');
    const ft = raw[pos];
    const cur = raw.slice(pos + 1, pos + 1 + rowSize);
    pos += 1 + rowSize;
    switch (ft) {
      case 0:
        break;
      case 1:
        for (let i = bytesPP; i < rowSize; i++) cur[i] = (cur[i] + cur[i - bytesPP]) & 0xff;
        break;
      case 2:
        for (let i = 0; i < rowSize; i++) cur[i] = (cur[i] + prev[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < rowSize; i++) {
          const left = i >= bytesPP ? cur[i - bytesPP] : 0;
          cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < rowSize; i++) {
          const a = i >= bytesPP ? cur[i - bytesPP] : 0;
          const c = i >= bytesPP ? prev[i - bytesPP] : 0;
          cur[i] = (cur[i] + paeth(a, prev[i], c)) & 0xff;
        }
        break;
      default:
        throw new ImageFormatError('bad filter type');
    }
    rows.push(cur);
    prev = cur;
  }
  return { rows, pos };
}

function buildImage(h: Header, raw: Uint8Array, palette: Uint32Array | undefined, trns: Uint8Array | undefined): GoImage {
  const { width, height, depth, colorType } = h;
  const useT = !!trns && (colorType === 0 || colorType === 2);
  // Image type selection mirrors Go's readImagePass.
  let img: GoImage;
  if (colorType === 0 && depth <= 8) img = useT ? newImage('NRGBA', width, height) : newImage('Gray', width, height);
  else if (colorType === 4 && depth === 8) img = newImage('NRGBA', width, height);
  else if (colorType === 2 && depth === 8) img = useT ? newImage('NRGBA', width, height) : newImage('RGBA', width, height);
  else if (colorType === 3) {
    const p = newImage('Gray', width, height);
    img = { ...p, kind: 'Paletted', palette: palette! };
  } else if (colorType === 6 && depth === 8) img = newImage('NRGBA', width, height);
  else if (colorType === 0) img = useT ? newImage16('NRGBA64', width, height) : newImage16('Gray16', width, height);
  else if (colorType === 4) img = newImage16('NRGBA64', width, height);
  else if (colorType === 2) img = useT ? newImage16('NRGBA64', width, height) : newImage16('RGBA64', width, height);
  else img = newImage16('NRGBA64', width, height);

  // Go stores transparent[] as raw tRNS bytes; low-bit grays scale byte 1 (uint8 wraparound).
  let ty8 = 0;
  if (useT && colorType === 0) {
    const mul = depth === 1 ? 0xff : depth === 2 ? 0x55 : depth === 4 ? 0x11 : 1;
    ty8 = (trns![1] * mul) & 0xff;
  }
  const t16 = (i: number) => (trns![2 * i] << 8) | trns![2 * i + 1];

  const n = img.kind === 'Gray' || img.kind === 'Paletted' || img.kind === 'Gray16' ? 1 : 4;
  const pix = (img as { pix: Uint8Array | Uint16Array }).pix;

  /** Decodes column x of an unfiltered row into Go's stored channel values. */
  const decodeAt = (row: Uint8Array, x: number): number[] => {
    if (depth < 8) {
      const ppb = 8 / depth;
      const shift = 8 - depth * ((x % ppb) + 1);
      const v = (row[Math.floor(x / ppb)] >> shift) & ((1 << depth) - 1);
      if (colorType === 3) return [v];
      const g = v * (depth === 1 ? 0xff : depth === 2 ? 0x55 : 0x11);
      return useT ? [g, g, g, g === ty8 ? 0 : 0xff] : [g];
    }
    if (depth === 8) {
      switch (colorType) {
        case 0: {
          const g = row[x];
          return useT ? [g, g, g, g === ty8 ? 0 : 0xff] : [g];
        }
        case 3:
          return [row[x]];
        case 4:
          return [row[2 * x], row[2 * x], row[2 * x], row[2 * x + 1]];
        case 2: {
          const r = row[3 * x];
          const g = row[3 * x + 1];
          const b = row[3 * x + 2];
          return [r, g, b, useT && r === trns![1] && g === trns![3] && b === trns![5] ? 0 : 0xff];
        }
        default:
          return [row[4 * x], row[4 * x + 1], row[4 * x + 2], row[4 * x + 3]];
      }
    }
    const s = (k: number) => (row[2 * k] << 8) | row[2 * k + 1];
    switch (colorType) {
      case 0: {
        const g = s(x);
        return useT ? [g, g, g, g === t16(0) ? 0 : 0xffff] : [g];
      }
      case 4:
        return [s(2 * x), s(2 * x), s(2 * x), s(2 * x + 1)];
      case 2: {
        const r = s(3 * x);
        const g = s(3 * x + 1);
        const b = s(3 * x + 2);
        return [r, g, b, useT && r === t16(0) && g === t16(1) && b === t16(2) ? 0 : 0xffff];
      }
      default:
        return [s(4 * x), s(4 * x + 1), s(4 * x + 2), s(4 * x + 3)];
    }
  };

  if (h.interlace === 0) {
    const { rows } = unfilter(raw, 0, width, height, h);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) pix.set(decodeAt(rows[y], x), y * img.stride + x * n);
    }
  } else {
    let pos = 0;
    for (const [xo, yo, xf, yf] of INTERLACING) {
      const pw = Math.floor((width - xo + xf - 1) / xf);
      const ph = Math.floor((height - yo + yf - 1) / yf);
      if (pw === 0 || ph === 0) continue;
      const r = unfilter(raw, pos, pw, ph, h);
      pos = r.pos;
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          pix.set(decodeAt(r.rows[y], x), (yo + y * yf) * img.stride + (xo + x * xf) * n);
        }
      }
    }
  }
  return img;
}

/** Encodes straight-alpha RGBA8 as a PNG (filter 0, zlib). */
export function encodePngRGBA(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const chunks = [chunk('IHDR', ihdr), chunk('IDAT', zlibSync(raw, { level: 9 })), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(8 + chunks.reduce((n, c) => n + c.length, 0));
  out.set(SIGNATURE, 0);
  let o = 8;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const c = new Uint8Array(12 + data.length);
  const dv = new DataView(c.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
  c.set(data, 8);
  dv.setUint32(8 + data.length, crc32(c, 4, 8 + data.length));
  return c;
}
