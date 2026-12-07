/**
 * JPEG decoder ported from Go's image/jpeg, so decoded samples (and the Go
 * image type: Gray, YCbCr with its subsampling, RGBA or CMYK) match what the
 * legacy tool saw exactly.
 *
 * Two inverse DCTs are provided: the one in Go 1.10 (which built the original
 * release binaries) and the rewritten one in current Go.
 *
 * Copyright 2011 The Go Authors. BSD-style license, see LICENSES/go.txt.
 * The Go 1.10 IDCT is derived from the MPEG Software Simulation Group's
 * idct.c, Copyright (C) 1996 MPEG Software Simulation Group.
 */
import { type GoImage, type ImgGray, type ImgYCbCr, type SubsampleRatio, cOffset, newImage, newYCbCr, rect, subImage } from './goimage';
import { ImageFormatError, checkSize } from './png';

export type IdctVariant = 'go1.10' | 'go1.26';

export function isJpeg(b: Uint8Array): boolean {
  return b.length >= 2 && b[0] === 0xff && b[1] === 0xd8;
}

const BLOCK = 64;
const MAX_TC = 1;
const MAX_TH = 3;
const MAX_TQ = 3;
const LUT_SIZE = 8;
const MAX_CODE_LENGTH = 16;

const UNZIG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21,
  28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54,
  47, 55, 62, 63,
];

class FormatErr extends ImageFormatError {
  constructor(msg: string) {
    super(`invalid JPEG format: ${msg}`);
  }
}
class Unsupported extends ImageFormatError {
  constructor(msg: string) {
    super(`unsupported JPEG feature: ${msg}`);
  }
}
const errMissingFF00 = 'missing 0xff00 sequence';
const errShortHuffmanData = 'short Huffman data';
class Sentinel extends FormatErr {
  constructor(public kind: string) {
    super(kind);
  }
}
class EOFError extends ImageFormatError {
  constructor() {
    super('unexpected end of JPEG data');
  }
}

interface Huffman {
  nCodes: number;
  lut: Uint16Array;
  vals: Uint8Array;
  minCodes: Int32Array;
  maxCodes: Int32Array;
  valsIndices: Int32Array;
}

const newHuffman = (): Huffman => ({
  nCodes: 0,
  lut: new Uint16Array(1 << LUT_SIZE),
  vals: new Uint8Array(256),
  minCodes: new Int32Array(MAX_CODE_LENGTH),
  maxCodes: new Int32Array(MAX_CODE_LENGTH),
  valsIndices: new Int32Array(MAX_CODE_LENGTH),
});

interface Component {
  h: number;
  v: number;
  c: number;
  tq: number;
}

class Decoder {
  private buf: Uint8Array;
  private i = 0;
  private nUnreadable = 0;
  // bit reader
  private ba = 0; // accumulator (uint32)
  private bm = 0; // mask (uint32)
  private bn = 0; // number of unread bits

  width = 0;
  height = 0;
  img1: ImgGray | null = null;
  img3: ImgYCbCr | null = null;
  blackPix: Uint8Array | null = null;
  blackStride = 0;
  ri = 0;
  nComp = 0;
  baseline = false;
  progressive = false;
  jfif = false;
  adobeTransformValid = false;
  adobeTransform = 0;
  eobRun = 0;
  comp: Component[] = [0, 1, 2, 3].map(() => ({ h: 0, v: 0, c: 0, tq: 0 }));
  progCoeffs: (Int32Array[] | null)[] = [null, null, null, null];
  huff: Huffman[][] = [0, 1].map(() => [0, 1, 2, 3].map(newHuffman));
  quant: Int32Array[] = [0, 1, 2, 3].map(() => new Int32Array(BLOCK));
  tmp = new Uint8Array(2 * BLOCK);

  constructor(
    bytes: Uint8Array,
    private idctVariant: IdctVariant,
  ) {
    this.buf = bytes;
  }

  // ---- byte reading (Go reader.go) ----
  private readByte(): number {
    if (this.i >= this.buf.length) throw new EOFError();
    this.nUnreadable = 0;
    return this.buf[this.i++];
  }

  private unreadByteStuffedByte() {
    this.i -= this.nUnreadable;
    this.nUnreadable = 0;
    if (this.bn >= 8) {
      this.ba >>>= 8;
      this.bn -= 8;
      this.bm >>>= 8;
    }
  }

  private readByteStuffedByte(): number {
    this.nUnreadable = 0;
    let x = this.readByte();
    this.nUnreadable = 1;
    if (x !== 0xff) return x;
    x = this.readByte();
    this.nUnreadable = 2;
    if (x !== 0x00) throw new Sentinel(errMissingFF00);
    return 0xff;
  }

  private dropUnreadable() {
    if (this.nUnreadable !== 0) {
      if (this.bn >= 8) this.unreadByteStuffedByte();
      this.nUnreadable = 0;
    }
  }

  private readFull(n: number, into: Uint8Array = this.tmp, at = 0) {
    this.dropUnreadable();
    if (this.i + n > this.buf.length) throw new EOFError();
    into.set(this.buf.subarray(this.i, this.i + n), at);
    this.i += n;
  }

  private ignore(n: number) {
    this.dropUnreadable();
    if (this.i + n > this.buf.length) throw new EOFError();
    this.i += n;
  }

  // ---- Huffman (Go huffman.go) ----
  private ensureNBits(n: number) {
    for (;;) {
      let c: number;
      try {
        c = this.readByteStuffedByte();
      } catch (e) {
        if (e instanceof EOFError) throw new Sentinel(errShortHuffmanData);
        throw e;
      }
      this.ba = ((this.ba << 8) | c) >>> 0;
      this.bn += 8;
      if (this.bm === 0) this.bm = 1 << 7;
      else this.bm = (this.bm << 8) >>> 0;
      if (this.bn >= n) break;
    }
  }

  private receiveExtend(t: number): number {
    if (this.bn < t) this.ensureNBits(t);
    this.bn -= t;
    this.bm = t >= 32 ? 0 : this.bm >>> t;
    const s = 1 << t;
    let x = (this.ba >>> this.bn) & (s - 1);
    if (x < s >> 1) x += (-1 << t) + 1;
    return x | 0;
  }

  private processDHT(n: number) {
    while (n > 0) {
      if (n < 17) throw new FormatErr('DHT has wrong length');
      this.readFull(17);
      const tc = this.tmp[0] >> 4;
      if (tc > MAX_TC) throw new FormatErr('bad Tc value');
      const th = this.tmp[0] & 0x0f;
      if (th > MAX_TH || (this.baseline && th > 1)) throw new FormatErr('bad Th value');
      const h = this.huff[tc][th];
      h.nCodes = 0;
      const nCodes = new Int32Array(MAX_CODE_LENGTH);
      for (let i = 0; i < MAX_CODE_LENGTH; i++) {
        nCodes[i] = this.tmp[i + 1];
        h.nCodes += nCodes[i];
      }
      if (h.nCodes === 0) throw new FormatErr('Huffman table has zero length');
      if (h.nCodes > 256) throw new FormatErr('Huffman table has excessive length');
      n -= h.nCodes + 17;
      if (n < 0) throw new FormatErr('DHT has wrong length');
      this.readFull(h.nCodes, h.vals, 0);
      h.lut.fill(0);
      let x = 0;
      let code = 0;
      for (let i = 0; i < LUT_SIZE; i++) {
        code <<= 1;
        for (let j = 0; j < nCodes[i]; j++) {
          const base = (code << (7 - i)) & 0xff;
          const lutValue = (h.vals[x] << 8) | (2 + i);
          for (let k = 0; k < 1 << (7 - i); k++) h.lut[base | k] = lutValue;
          code++;
          x++;
        }
      }
      let c = 0;
      let index = 0;
      for (let i = 0; i < MAX_CODE_LENGTH; i++) {
        const nc = nCodes[i];
        if (nc === 0) {
          h.minCodes[i] = -1;
          h.maxCodes[i] = -1;
          h.valsIndices[i] = -1;
        } else {
          h.minCodes[i] = c;
          h.maxCodes[i] = c + nc - 1;
          h.valsIndices[i] = index;
          c += nc;
          index += nc;
        }
        c <<= 1;
      }
    }
  }

  private decodeHuffman(h: Huffman): number {
    if (h.nCodes === 0) throw new FormatErr('uninitialized Huffman table');
    let slow = false;
    if (this.bn < 8) {
      try {
        this.ensureNBits(8);
      } catch (e) {
        if (!(e instanceof Sentinel)) throw e;
        if (this.nUnreadable !== 0) this.unreadByteStuffedByte();
        slow = true;
      }
    }
    if (!slow) {
      const v = h.lut[(this.ba >>> (this.bn - LUT_SIZE)) & 0xff];
      if (v !== 0) {
        const n = (v & 0xff) - 1;
        this.bn -= n;
        this.bm >>>= n;
        return v >> 8;
      }
    }
    for (let i = 0, code = 0; i < MAX_CODE_LENGTH; i++) {
      if (this.bn === 0) this.ensureNBits(1);
      if ((this.ba & this.bm) >>> 0 !== 0) code |= 1;
      this.bn--;
      this.bm >>>= 1;
      if (code <= h.maxCodes[i]) return h.vals[h.valsIndices[i] + code - h.minCodes[i]];
      code <<= 1;
    }
    throw new FormatErr('bad Huffman code');
  }

  private decodeBit(): boolean {
    if (this.bn === 0) this.ensureNBits(1);
    const ret = (this.ba & this.bm) >>> 0 !== 0;
    this.bn--;
    this.bm >>>= 1;
    return ret;
  }

  private decodeBits(n: number): number {
    if (this.bn < n) this.ensureNBits(n);
    let ret = this.ba >>> (this.bn - n);
    ret &= (1 << n) - 1;
    this.bn -= n;
    this.bm >>>= n;
    return ret;
  }

  // ---- markers (Go reader.go) ----
  private processSOF(n: number) {
    if (this.nComp !== 0) throw new FormatErr('multiple SOF markers');
    if (n === 6 + 3) this.nComp = 1;
    else if (n === 6 + 9) this.nComp = 3;
    else if (n === 6 + 12) this.nComp = 4;
    else throw new Unsupported('number of components');
    this.readFull(n);
    const t = this.tmp;
    if (t[0] !== 8) throw new Unsupported('precision');
    this.height = (t[1] << 8) + t[2];
    this.width = (t[3] << 8) + t[4];
    if (t[5] !== this.nComp) throw new FormatErr('SOF has wrong length');
    checkSize(this.width, this.height);
    for (let i = 0; i < this.nComp; i++) {
      const comp = this.comp[i];
      comp.c = t[6 + 3 * i];
      for (let j = 0; j < i; j++) if (comp.c === this.comp[j].c) throw new FormatErr('repeated component identifier');
      comp.tq = t[8 + 3 * i];
      if (comp.tq > MAX_TQ) throw new FormatErr('bad Tq value');
      const hv = t[7 + 3 * i];
      let h = hv >> 4;
      let v = hv & 0x0f;
      if (h < 1 || h > 4 || v < 1 || v > 4) throw new FormatErr('luma/chroma subsampling ratio');
      if (h === 3 || v === 3) throw new Unsupported('luma/chroma subsampling ratio');
      switch (this.nComp) {
        case 1:
          h = 1;
          v = 1;
          break;
        case 3:
          if (i === 0 && v === 4) throw new Unsupported('luma/chroma subsampling ratio');
          if (i === 1 && (this.comp[0].h % h !== 0 || this.comp[0].v % v !== 0)) {
            throw new Unsupported('luma/chroma subsampling ratio');
          }
          if (i === 2 && (this.comp[1].h !== h || this.comp[1].v !== v)) {
            throw new Unsupported('luma/chroma subsampling ratio');
          }
          break;
        case 4:
          if (i === 0 && hv !== 0x11 && hv !== 0x22) throw new Unsupported('luma/chroma subsampling ratio');
          if ((i === 1 || i === 2) && hv !== 0x11) throw new Unsupported('luma/chroma subsampling ratio');
          if (i === 3 && (this.comp[0].h !== h || this.comp[0].v !== v)) {
            throw new Unsupported('luma/chroma subsampling ratio');
          }
          break;
      }
      comp.h = h;
      comp.v = v;
    }
  }

  private processDQT(n: number) {
    while (n > 0) {
      n--;
      const x = this.readByte();
      const tq = x & 0x0f;
      if (tq > MAX_TQ) throw new FormatErr('bad Tq value');
      const pq = x >> 4;
      if (pq === 0) {
        if (n < BLOCK) break;
        n -= BLOCK;
        this.readFull(BLOCK);
        for (let i = 0; i < BLOCK; i++) this.quant[tq][i] = this.tmp[i];
      } else if (pq === 1) {
        if (n < 2 * BLOCK) break;
        n -= 2 * BLOCK;
        this.readFull(2 * BLOCK);
        for (let i = 0; i < BLOCK; i++) this.quant[tq][i] = (this.tmp[2 * i] << 8) | this.tmp[2 * i + 1];
      } else {
        throw new FormatErr('bad Pq value');
      }
    }
    if (n !== 0) throw new FormatErr('DQT has wrong length');
  }

  private processDRI(n: number) {
    if (n !== 2) throw new FormatErr('DRI has wrong length');
    this.readFull(2);
    this.ri = (this.tmp[0] << 8) + this.tmp[1];
  }

  private processApp0(n: number) {
    if (n < 5) return this.ignore(n);
    this.readFull(5);
    n -= 5;
    const t = this.tmp;
    this.jfif = t[0] === 0x4a && t[1] === 0x46 && t[2] === 0x49 && t[3] === 0x46 && t[4] === 0;
    if (n > 0) this.ignore(n);
  }

  private processApp14(n: number) {
    if (n < 12) return this.ignore(n);
    this.readFull(12);
    n -= 12;
    const t = this.tmp;
    if (t[0] === 0x41 && t[1] === 0x64 && t[2] === 0x6f && t[3] === 0x62 && t[4] === 0x65) {
      this.adobeTransformValid = true;
      this.adobeTransform = t[11];
    }
    if (n > 0) this.ignore(n);
  }

  decode(): GoImage {
    this.readFull(2);
    if (this.tmp[0] !== 0xff || this.tmp[1] !== 0xd8) throw new FormatErr('missing SOI marker');
    for (;;) {
      this.readFull(2);
      while (this.tmp[0] !== 0xff) {
        this.tmp[0] = this.tmp[1];
        this.tmp[1] = this.readByte();
      }
      let marker = this.tmp[1];
      if (marker === 0) continue;
      while (marker === 0xff) marker = this.readByte();
      if (marker === 0xd9) break; // EOI
      if (marker >= 0xd0 && marker <= 0xd7) continue; // RSTn
      this.readFull(2);
      const n = (this.tmp[0] << 8) + this.tmp[1] - 2;
      if (n < 0) throw new FormatErr('short segment length');
      switch (marker) {
        case 0xc0:
        case 0xc1:
        case 0xc2:
          this.baseline = marker === 0xc0;
          this.progressive = marker === 0xc2;
          this.processSOF(n);
          break;
        case 0xc4:
          this.processDHT(n);
          break;
        case 0xdb:
          this.processDQT(n);
          break;
        case 0xda:
          this.processSOS(n);
          break;
        case 0xdd:
          this.processDRI(n);
          break;
        case 0xe0:
          this.processApp0(n);
          break;
        case 0xee:
          this.processApp14(n);
          break;
        default:
          if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) this.ignore(n);
          else if (marker < 0xc0) throw new FormatErr('unknown marker');
          else throw new Unsupported('unknown marker');
      }
    }
    if (this.progressive) this.reconstructProgressiveImage();
    if (this.img1) return this.img1;
    if (this.img3) {
      if (this.blackPix) return this.applyBlack();
      if (this.isRGB()) return this.convertToRGB();
      return this.img3;
    }
    throw new FormatErr('missing SOS marker');
  }

  private isRGB(): boolean {
    if (this.jfif) return false;
    if (this.adobeTransformValid && this.adobeTransform === 0) return true;
    return this.comp[0].c === 0x52 && this.comp[1].c === 0x47 && this.comp[2].c === 0x42;
  }

  private convertToRGB(): GoImage {
    const img3 = this.img3!;
    const cScale = Math.trunc(this.comp[0].h / this.comp[1].h);
    const w = this.width;
    const img = newImage('RGBA', w, this.height);
    for (let y = 0; y < this.height; y++) {
      const po = y * img.stride;
      const yo = img3.yOff + y * img3.yStride;
      const co = img3.cOff + cOffset(img3, 0, y);
      for (let i = 0; i < w; i++) {
        img.pix[po + 4 * i] = img3.y[yo + i];
        img.pix[po + 4 * i + 1] = img3.cb[co + Math.trunc(i / cScale)];
        img.pix[po + 4 * i + 2] = img3.cr[co + Math.trunc(i / cScale)];
        img.pix[po + 4 * i + 3] = 255;
      }
    }
    return img;
  }

  private applyBlack(): GoImage {
    if (!this.adobeTransformValid) {
      throw new Unsupported("unknown color model: 4-component JPEG doesn't have Adobe APP14 metadata");
    }
    const img3 = this.img3!;
    const w = this.width;
    const h = this.height;
    const out = newImage('CMYK', w, h);
    const black = this.blackPix!;
    if (this.adobeTransform !== 0) {
      // YCbCr -> RGB via image/internal/imageutil.DrawYCbCr, then K in the 4th byte.
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const yi = img3.yOff + y * img3.yStride + x;
          const ci = img3.cOff + cOffset(img3, x, y);
          const [r, g, b] = ycbcrToRGB8(img3.y[yi], img3.cb[ci], img3.cr[ci]);
          const i = y * out.stride + x * 4;
          out.pix[i] = r;
          out.pix[i + 1] = g;
          out.pix[i + 2] = b;
          out.pix[i + 3] = 255 - black[y * this.blackStride + x];
        }
      }
      return out;
    }
    const planes: [Uint8Array, number, number][] = [
      [img3.y, img3.yStride, img3.yOff],
      [img3.cb, img3.cStride, img3.cOff],
      [img3.cr, img3.cStride, img3.cOff],
      [black, this.blackStride, 0],
    ];
    planes.forEach(([src, stride, off], t) => {
      const sub = this.comp[t].h !== this.comp[0].h || this.comp[t].v !== this.comp[0].v;
      for (let y = 0; y < h; y++) {
        const sy = sub ? y >> 1 : y;
        for (let x = 0; x < w; x++) {
          const sx = sub ? x >> 1 : x;
          out.pix[y * out.stride + x * 4 + t] = 255 - src[off + sy * stride + sx];
        }
      }
    });
    return out;
  }

  // ---- scans (Go scan.go) ----
  private makeImg(mxx: number, myy: number) {
    if (this.nComp === 1) {
      const m = newImage('Gray', 8 * mxx, 8 * myy);
      this.img1 = subImage(m, rect(0, 0, this.width, this.height)) as ImgGray;
      return;
    }
    const h0 = this.comp[0].h;
    const v0 = this.comp[0].v;
    const hRatio = h0 / this.comp[1].h;
    const vRatio = v0 / this.comp[1].v;
    const ratios: Record<number, SubsampleRatio> = {
      0x11: '444',
      0x12: '440',
      0x21: '422',
      0x22: '420',
      0x41: '411',
      0x42: '410',
    };
    const ratio = ratios[(hRatio << 4) | vRatio];
    if (!ratio) throw new Unsupported('luma/chroma subsampling ratio');
    const m = newYCbCr(rect(0, 0, 8 * h0 * mxx, 8 * v0 * myy), ratio);
    this.img3 = subImage(m, rect(0, 0, this.width, this.height)) as ImgYCbCr;
    if (this.nComp === 4) {
      const h3 = this.comp[3].h;
      const v3 = this.comp[3].v;
      this.blackPix = new Uint8Array(8 * h3 * mxx * 8 * v3 * myy);
      this.blackStride = 8 * h3 * mxx;
    }
  }

  private processSOS(n: number) {
    if (this.nComp === 0) throw new FormatErr('missing SOF marker');
    if (n < 6 || 4 + 2 * this.nComp < n || n % 2 !== 0) throw new FormatErr('SOS has wrong length');
    this.readFull(n);
    const t = this.tmp;
    const nComp = t[0];
    if (n !== 4 + 2 * nComp) throw new FormatErr('SOS length inconsistent with number of components');
    const scan: { compIndex: number; td: number; ta: number }[] = [];
    let totalHV = 0;
    for (let i = 0; i < nComp; i++) {
      const cs = t[1 + 2 * i];
      let compIndex = -1;
      for (let j = 0; j < this.nComp; j++) if (cs === this.comp[j].c) compIndex = j;
      if (compIndex < 0) throw new FormatErr('unknown component selector');
      for (let j = 0; j < i; j++) if (scan[j].compIndex === compIndex) throw new FormatErr('repeated component selector');
      totalHV += this.comp[compIndex].h * this.comp[compIndex].v;
      const td = t[2 + 2 * i] >> 4;
      if (td > MAX_TH || (this.baseline && td > 1)) throw new FormatErr('bad Td value');
      const ta = t[2 + 2 * i] & 0x0f;
      if (ta > MAX_TH || (this.baseline && ta > 1)) throw new FormatErr('bad Ta value');
      scan.push({ compIndex, td, ta });
    }
    if (this.nComp > 1 && totalHV > 10) throw new FormatErr('total sampling factors too large');
    let zigStart = 0;
    let zigEnd = BLOCK - 1;
    let ah = 0;
    let al = 0;
    if (this.progressive) {
      zigStart = t[1 + 2 * nComp];
      zigEnd = t[2 + 2 * nComp];
      ah = t[3 + 2 * nComp] >> 4;
      al = t[3 + 2 * nComp] & 0x0f;
      if ((zigStart === 0 && zigEnd !== 0) || zigStart > zigEnd || BLOCK <= zigEnd) {
        throw new FormatErr('bad spectral selection bounds');
      }
      if (zigStart !== 0 && nComp !== 1) throw new FormatErr('progressive AC coefficients for more than one component');
      if (ah !== 0 && ah !== al + 1) throw new FormatErr('bad successive approximation values');
    }
    const h0 = this.comp[0].h;
    const v0 = this.comp[0].v;
    const mxx = Math.trunc((this.width + 8 * h0 - 1) / (8 * h0));
    const myy = Math.trunc((this.height + 8 * v0 - 1) / (8 * v0));
    if (!this.img1 && !this.img3) this.makeImg(mxx, myy);
    if (this.progressive) {
      for (const s of scan) {
        if (!this.progCoeffs[s.compIndex]) {
          const c = this.comp[s.compIndex];
          this.progCoeffs[s.compIndex] = Array.from({ length: mxx * myy * c.h * c.v }, () => new Int32Array(BLOCK));
        }
      }
    }
    this.ba = 0;
    this.bm = 0;
    this.bn = 0;
    let mcu = 0;
    let expectedRST = 0xd0;
    const dc = [0, 0, 0, 0];
    let bx = 0;
    let by = 0;
    let blockCount = 0;
    for (let my = 0; my < myy; my++) {
      for (let mx = 0; mx < mxx; mx++) {
        for (let i = 0; i < nComp; i++) {
          const compIndex = scan[i].compIndex;
          const hi = this.comp[compIndex].h;
          const vi = this.comp[compIndex].v;
          for (let j = 0; j < hi * vi; j++) {
            if (nComp !== 1) {
              bx = hi * mx + (j % hi);
              by = vi * my + Math.trunc(j / hi);
            } else {
              const q = mxx * hi;
              bx = blockCount % q;
              by = Math.trunc(blockCount / q);
              blockCount++;
              if (bx * 8 >= this.width || by * 8 >= this.height) continue;
            }
            let b: Int32Array;
            if (this.progressive) b = this.progCoeffs[compIndex]![by * mxx * hi + bx];
            else b = new Int32Array(BLOCK);
            if (ah !== 0) {
              this.refine(b, this.huff[1][scan[i].ta], zigStart, zigEnd, 1 << al);
            } else {
              let zig = zigStart;
              if (zig === 0) {
                zig++;
                const value = this.decodeHuffman(this.huff[0][scan[i].td]);
                if (value > 16) throw new Unsupported('excessive DC component');
                const dcDelta = this.receiveExtend(value);
                dc[compIndex] = (dc[compIndex] + dcDelta) | 0;
                b[0] = dc[compIndex] << al;
              }
              if (zig <= zigEnd && this.eobRun > 0) {
                this.eobRun--;
              } else {
                const huff = this.huff[1][scan[i].ta];
                for (; zig <= zigEnd; zig++) {
                  const value = this.decodeHuffman(huff);
                  const val0 = value >> 4;
                  const val1 = value & 0x0f;
                  if (val1 !== 0) {
                    zig += val0;
                    if (zig > zigEnd) break;
                    const ac = this.receiveExtend(val1);
                    b[UNZIG[zig]] = ac << al;
                  } else {
                    if (val0 !== 0x0f) {
                      this.eobRun = (1 << val0) & 0xffff;
                      if (val0 !== 0) this.eobRun = (this.eobRun | this.decodeBits(val0)) & 0xffff;
                      this.eobRun = (this.eobRun - 1) & 0xffff;
                      break;
                    }
                    zig += 0x0f;
                  }
                }
              }
            }
            if (this.progressive) continue;
            this.reconstructBlock(b, bx, by, compIndex);
          }
        }
        mcu++;
        if (this.ri > 0 && mcu % this.ri === 0 && mcu < mxx * myy) {
          this.readFull(2);
          if (this.tmp[0] !== 0xff || this.tmp[1] !== expectedRST) {
            if (this.idctVariant === 'go1.10') throw new FormatErr('bad RST marker');
            this.findRST(expectedRST);
          }
          expectedRST++;
          if (expectedRST === 0xd8) expectedRST = 0xd0;
          this.ba = 0;
          this.bm = 0;
          this.bn = 0;
          dc.fill(0);
          this.eobRun = 0;
        }
      }
    }
  }

  private findRST(expected: number) {
    for (;;) {
      let i = 0;
      if (this.tmp[0] === 0xff) {
        if (this.tmp[1] === expected) return;
        else if (this.tmp[1] === 0xff) i = 1;
        else if (this.tmp[1] !== 0x00) throw new FormatErr('bad RST marker');
      } else if (this.tmp[1] === 0xff) {
        this.tmp[0] = 0xff;
        i = 1;
      }
      this.readFull(2 - i, this.tmp, i);
    }
  }

  private refine(b: Int32Array, h: Huffman, zigStart: number, zigEnd: number, delta: number) {
    if (zigStart === 0) {
      if (zigEnd !== 0) throw new FormatErr('unreachable');
      if (this.decodeBit()) b[0] |= delta;
      return;
    }
    let zig = zigStart;
    if (this.eobRun === 0) {
      for (; zig <= zigEnd; zig++) {
        let z = 0;
        const value = this.decodeHuffman(h);
        const val0 = value >> 4;
        const val1 = value & 0x0f;
        let eob = false;
        if (val1 === 0) {
          if (val0 !== 0x0f) {
            this.eobRun = (1 << val0) & 0xffff;
            if (val0 !== 0) this.eobRun = (this.eobRun | this.decodeBits(val0)) & 0xffff;
            eob = true;
          }
        } else if (val1 === 1) {
          z = delta;
          if (!this.decodeBit()) z = -z;
        } else {
          throw new FormatErr('unexpected Huffman code');
        }
        if (eob) break;
        zig = this.refineNonZeroes(b, zig, zigEnd, val0, delta);
        if (zig > zigEnd) throw new FormatErr('too many coefficients');
        if (z !== 0) b[UNZIG[zig]] = z;
      }
    }
    if (this.eobRun > 0) {
      this.eobRun--;
      this.refineNonZeroes(b, zig, zigEnd, -1, delta);
    }
  }

  private refineNonZeroes(b: Int32Array, zig: number, zigEnd: number, nz: number, delta: number): number {
    for (; zig <= zigEnd; zig++) {
      const u = UNZIG[zig];
      if (b[u] === 0) {
        if (nz === 0) break;
        nz--;
        continue;
      }
      if (!this.decodeBit()) continue;
      if (b[u] >= 0) b[u] += delta;
      else b[u] -= delta;
    }
    return zig;
  }

  private reconstructProgressiveImage() {
    const h0 = this.comp[0].h;
    const mxx = Math.trunc((this.width + 8 * h0 - 1) / (8 * h0));
    for (let i = 0; i < this.nComp; i++) {
      const coeffs = this.progCoeffs[i];
      if (!coeffs) continue;
      const v = Math.trunc((8 * this.comp[0].v) / this.comp[i].v);
      const h = Math.trunc((8 * this.comp[0].h) / this.comp[i].h);
      const stride = mxx * this.comp[i].h;
      for (let by = 0; by * v < this.height; by++) {
        for (let bx = 0; bx * h < this.width; bx++) this.reconstructBlock(coeffs[by * stride + bx], bx, by, i);
      }
    }
  }

  private reconstructBlock(b: Int32Array, bx: number, by: number, compIndex: number) {
    const qt = this.quant[this.comp[compIndex].tq];
    for (let zig = 0; zig < BLOCK; zig++) b[UNZIG[zig]] = Math.imul(b[UNZIG[zig]], qt[zig]);
    if (this.idctVariant === 'go1.10') idctGo110(b);
    else idctGo126(b);
    let dst: Uint8Array;
    let stride: number;
    let base: number;
    if (this.nComp === 1) {
      const m = this.img1!;
      dst = m.pix;
      stride = m.stride;
      base = m.off + 8 * (by * stride + bx);
    } else {
      const m = this.img3!;
      switch (compIndex) {
        case 0:
          dst = m.y;
          stride = m.yStride;
          base = m.yOff + 8 * (by * stride + bx);
          break;
        case 1:
          dst = m.cb;
          stride = m.cStride;
          base = m.cOff + 8 * (by * stride + bx);
          break;
        case 2:
          dst = m.cr;
          stride = m.cStride;
          base = m.cOff + 8 * (by * stride + bx);
          break;
        case 3:
          dst = this.blackPix!;
          stride = this.blackStride;
          base = 8 * (by * stride + bx);
          break;
        default:
          throw new Unsupported('too many components');
      }
    }
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        let c = b[y * 8 + x];
        if (c < -128) c = 0;
        else if (c > 127) c = 255;
        else c += 128;
        dst[base + y * stride + x] = c;
      }
    }
  }
}

/** image/internal/imageutil.DrawYCbCr per-pixel conversion (8-bit result). */
function ycbcrToRGB8(Y: number, Cb: number, Cr: number): [number, number, number] {
  const yy1 = Y * 0x10101;
  const cb1 = Cb - 128;
  const cr1 = Cr - 128;
  const f = (v: number) => ((v & 0xff000000) === 0 ? (v >> 16) & 0xff : ~(v >> 31) & 0xff);
  return [f(yy1 + 91881 * cr1), f(yy1 - 22554 * cb1 - 46802 * cr1), f(yy1 + 116130 * cb1)];
}

// ---- Go 1.10 IDCT (MPEG Software Simulation Group algorithm) ----
const W1 = 2841;
const W2 = 2676;
const W3 = 2408;
const W5 = 1609;
const W6 = 1108;
const W7 = 565;
const W1PW7 = W1 + W7;
const W1MW7 = W1 - W7;
const W2PW6 = W2 + W6;
const W2MW6 = W2 - W6;
const W3PW5 = W3 + W5;
const W3MW5 = W3 - W5;
const R2 = 181;
const mul = Math.imul;

function idctGo110(src: Int32Array) {
  for (let y = 0; y < 8; y++) {
    const y8 = y * 8;
    if (
      src[y8 + 1] === 0 &&
      src[y8 + 2] === 0 &&
      src[y8 + 3] === 0 &&
      src[y8 + 4] === 0 &&
      src[y8 + 5] === 0 &&
      src[y8 + 6] === 0 &&
      src[y8 + 7] === 0
    ) {
      const dc = src[y8] << 3;
      for (let k = 0; k < 8; k++) src[y8 + k] = dc;
      continue;
    }
    let x0 = ((src[y8] << 11) + 128) | 0;
    let x1 = src[y8 + 4] << 11;
    let x2 = src[y8 + 6];
    let x3 = src[y8 + 2];
    let x4 = src[y8 + 1];
    let x5 = src[y8 + 7];
    let x6 = src[y8 + 5];
    let x7 = src[y8 + 3];
    let x8 = mul(W7, (x4 + x5) | 0);
    x4 = (x8 + mul(W1MW7, x4)) | 0;
    x5 = (x8 - mul(W1PW7, x5)) | 0;
    x8 = mul(W3, (x6 + x7) | 0);
    x6 = (x8 - mul(W3MW5, x6)) | 0;
    x7 = (x8 - mul(W3PW5, x7)) | 0;
    x8 = (x0 + x1) | 0;
    x0 = (x0 - x1) | 0;
    x1 = mul(W6, (x3 + x2) | 0);
    x2 = (x1 - mul(W2PW6, x2)) | 0;
    x3 = (x1 + mul(W2MW6, x3)) | 0;
    x1 = (x4 + x6) | 0;
    x4 = (x4 - x6) | 0;
    x6 = (x5 + x7) | 0;
    x5 = (x5 - x7) | 0;
    x7 = (x8 + x3) | 0;
    x8 = (x8 - x3) | 0;
    x3 = (x0 + x2) | 0;
    x0 = (x0 - x2) | 0;
    x2 = (mul(R2, (x4 + x5) | 0) + 128) >> 8;
    x4 = (mul(R2, (x4 - x5) | 0) + 128) >> 8;
    src[y8] = (x7 + x1) >> 8;
    src[y8 + 1] = (x3 + x2) >> 8;
    src[y8 + 2] = (x0 + x4) >> 8;
    src[y8 + 3] = (x8 + x6) >> 8;
    src[y8 + 4] = (x8 - x6) >> 8;
    src[y8 + 5] = (x0 - x4) >> 8;
    src[y8 + 6] = (x3 - x2) >> 8;
    src[y8 + 7] = (x7 - x1) >> 8;
  }
  for (let x = 0; x < 8; x++) {
    let y0 = ((src[x] << 8) + 8192) | 0;
    let y1 = src[32 + x] << 8;
    let y2 = src[48 + x];
    let y3 = src[16 + x];
    let y4 = src[8 + x];
    let y5 = src[56 + x];
    let y6 = src[40 + x];
    let y7 = src[24 + x];
    let y8 = (mul(W7, (y4 + y5) | 0) + 4) | 0;
    y4 = (y8 + mul(W1MW7, y4)) >> 3;
    y5 = (y8 - mul(W1PW7, y5)) >> 3;
    y8 = (mul(W3, (y6 + y7) | 0) + 4) | 0;
    y6 = (y8 - mul(W3MW5, y6)) >> 3;
    y7 = (y8 - mul(W3PW5, y7)) >> 3;
    y8 = (y0 + y1) | 0;
    y0 = (y0 - y1) | 0;
    y1 = (mul(W6, (y3 + y2) | 0) + 4) | 0;
    y2 = (y1 - mul(W2PW6, y2)) >> 3;
    y3 = (y1 + mul(W2MW6, y3)) >> 3;
    y1 = (y4 + y6) | 0;
    y4 = (y4 - y6) | 0;
    y6 = (y5 + y7) | 0;
    y5 = (y5 - y7) | 0;
    y7 = (y8 + y3) | 0;
    y8 = (y8 - y3) | 0;
    y3 = (y0 + y2) | 0;
    y0 = (y0 - y2) | 0;
    y2 = (mul(R2, (y4 + y5) | 0) + 128) >> 8;
    y4 = (mul(R2, (y4 - y5) | 0) + 128) >> 8;
    src[x] = (y7 + y1) >> 14;
    src[8 + x] = (y3 + y2) >> 14;
    src[16 + x] = (y0 + y4) >> 14;
    src[24 + x] = (y8 + y6) >> 14;
    src[32 + x] = (y8 - y6) >> 14;
    src[40 + x] = (y0 - y4) >> 14;
    src[48 + x] = (y3 - y2) >> 14;
    src[56 + x] = (y7 - y1) >> 14;
  }
}

// ---- Go 1.22+ IDCT (dct.go, Russ Cox's 2025 rewrite) ----
// Constants are c(x, bits) evaluated from Go's 60-bit fixed-point values.
const R_C6 = 70936; // c(sqrt2inv_cos6, 18)
const R_S6 = 171254; // c(sqrt2inv_sin6, 18)
const R_SQ = 181; // c(sqrt2inv, 8)
const K_C3 = 3406; // c(cos3, 12)
const K_S3 = 2276; // c(sin3, 12)
const K_C1 = 4017; // c(cos1, 12)
const K_S1 = 799; // c(sin1, 12)
const C_C6 = 1108; // c(sqrt2inv_cos6, 12)
const C_S6 = 2676; // c(sqrt2inv_sin6, 12)
const C_SQ = 11585; // c(sqrt2inv, 14)

/** dctBox(x0, x1, kcos, ksin) with Go int32 wraparound. */
function box(x0: number, x1: number, kcos: number, ksin: number): [number, number] {
  const ksum = mul(kcos, (x0 + x1) | 0);
  return [(ksum + mul((ksin - kcos) | 0, x1)) | 0, (ksum - mul((kcos + ksin) | 0, x0)) | 0];
}

function idctGo126(b: Int32Array) {
  for (let i = 0; i < 8; i++) {
    const o = 8 * i;
    let x0 = b[o];
    let x7 = b[o + 1];
    let x2 = b[o + 2];
    let x5 = b[o + 3];
    let x1 = b[o + 4];
    let x6 = b[o + 5];
    let x3 = b[o + 6];
    let x4 = b[o + 7];
    x0 <<= 17;
    x1 <<= 17;
    [x0, x1] = [(x0 + x1) | 0, (x0 - x1) | 0];
    [x2, x3] = box(x2, x3, R_C6, -R_S6);
    [x1, x2] = [(x1 + x2) | 0, (x1 - x2) | 0];
    [x0, x3] = [(x0 + x3) | 0, (x0 - x3) | 0];
    x4 <<= 7;
    x7 <<= 7;
    [x7, x4] = [(x7 + x4) | 0, (x7 - x4) | 0];
    x6 = mul(x6, R_SQ);
    x5 = mul(x5, R_SQ);
    [x7, x5] = [(x7 + x5) | 0, (x7 - x5) | 0];
    [x4, x6] = [(x4 + x6) | 0, (x4 - x6) | 0];
    [x4, x7] = box(x4 >> 2, x7 >> 2, K_C3, -K_S3);
    [x5, x6] = box(x5 >> 2, x6 >> 2, K_C1, -K_S1);
    [x0, x7] = [(x0 + x7) | 0, (x0 - x7) | 0];
    [x1, x6] = [(x1 + x6) | 0, (x1 - x6) | 0];
    [x2, x5] = [(x2 + x5) | 0, (x2 - x5) | 0];
    [x3, x4] = [(x3 + x4) | 0, (x3 - x4) | 0];
    b[o] = x0;
    b[o + 1] = x1;
    b[o + 2] = x2;
    b[o + 3] = x3;
    b[o + 4] = x4;
    b[o + 5] = x5;
    b[o + 6] = x6;
    b[o + 7] = x7;
  }
  for (let i = 0; i < 8; i++) {
    let x0 = b[i];
    let x7 = b[8 + i];
    let x2 = b[16 + i];
    let x5 = b[24 + i];
    let x1 = b[32 + i];
    let x6 = b[40 + i];
    let x3 = b[48 + i];
    let x4 = b[56 + i];
    x0 = (x0 + (1 << 19)) | 0;
    [x0, x1] = [((x0 + x1) | 0) >> 2, ((x0 - x1) | 0) >> 2];
    [x2, x3] = box(x2 >> 13, x3 >> 13, C_C6, -C_S6);
    [x1, x2] = [(x1 + x2) | 0, (x1 - x2) | 0];
    [x0, x3] = [(x0 + x3) | 0, (x0 - x3) | 0];
    [x7, x4] = [(x7 + x4) | 0, (x7 - x4) | 0];
    x5 = mul(x5 >> 13, C_SQ);
    x6 = mul(x6 >> 13, C_SQ);
    [x7, x5] = [(x7 + x5) | 0, (x7 - x5) | 0];
    [x4, x6] = [(x4 + x6) | 0, (x4 - x6) | 0];
    [x4, x7] = box(x4 >> 14, x7 >> 14, K_C3, -K_S3);
    [x5, x6] = box(x5 >> 14, x6 >> 14, K_C1, -K_S1);
    [x0, x7] = [(x0 + x7) | 0, (x0 - x7) | 0];
    [x1, x6] = [(x1 + x6) | 0, (x1 - x6) | 0];
    [x2, x5] = [(x2 + x5) | 0, (x2 - x5) | 0];
    [x3, x4] = [(x3 + x4) | 0, (x3 - x4) | 0];
    b[i] = x0 >> 18;
    b[8 + i] = x1 >> 18;
    b[16 + i] = x2 >> 18;
    b[24 + i] = x3 >> 18;
    b[32 + i] = x4 >> 18;
    b[40 + i] = x5 >> 18;
    b[48 + i] = x6 >> 18;
    b[56 + i] = x7 >> 18;
  }
}

export function decodeJpeg(bytes: Uint8Array, idct: IdctVariant = 'go1.10'): GoImage {
  return new Decoder(bytes, idct).decode();
}
