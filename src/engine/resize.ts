/**
 * Port of github.com/nfnt/resize (commit 83c6a99, 2018-02-21) as used by the
 * legacy tool: `resize.Thumbnail(14, 14, img, resize.Bilinear)`.
 *
 * Only the bilinear path is ported. Each Go image type keeps its own code path
 * because the original rounds differently per type.
 *
 * Original code: Copyright (c) 2012, Jan Schlicht <jan.schlicht@gmail.com>
 * ISC License, see LICENSES/nfnt-resize.txt.
 */
import {
  type GoImage,
  type Img16x4,
  type Img8x4,
  type ImgGray,
  type ImgGray16,
  type ImgYCbCr,
  type SubsampleRatio,
  at,
  dx,
  dy,
  newImage,
  newImage16,
  newYCbCr,
  rect,
} from './goimage';

const BILINEAR_TAPS = 2;
const BLUR = 1.0;

function linear(x: number): number {
  x = Math.abs(x);
  return x <= 1 ? 1 - x : 0;
}

interface Weights {
  coeffs: Int32Array;
  start: Int32Array;
  filterLength: number;
}

function createWeights(outLen: number, scale: number, mult: number): Weights {
  const filterLength = BILINEAR_TAPS * Math.max(Math.ceil(BLUR * scale), 1);
  const filterFactor = Math.min(1 / (BLUR * scale), 1);
  const coeffs = new Int32Array(outLen * filterLength);
  const start = new Int32Array(outLen);
  for (let y = 0; y < outLen; y++) {
    let interpX = scale * (y + 0.5) - 0.5;
    start[y] = Math.trunc(interpX) - filterLength / 2 + 1;
    interpX -= start[y];
    for (let i = 0; i < filterLength; i++) {
      const v = (interpX - i) * filterFactor;
      coeffs[y * filterLength + i] = Math.trunc(linear(v) * mult);
    }
  }
  return { coeffs, start, filterLength };
}

const clamp8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
const clamp16 = (v: number) => (v < 0 ? 0 : v > 65535 ? 65535 : v);
const clampIdx = (xi: number, maxX: number) => (xi < 0 ? 0 : xi >= maxX ? maxX : xi);

/**
 * One horizontal pass. Reads rows of `src` (as Go reads `in.Pix[x*in.Stride:]`)
 * and writes a transposed result: out(x=row, y=column).
 * `read(rowBase, xi, c)` fetches channel c of column xi of the given row.
 */
function pass(
  outW: number,
  outH: number,
  srcW: number,
  channels: number,
  w: Weights,
  read: (row: number, xi: number, c: number) => number,
  write: (x: number, y: number, c: number, v: number) => void,
): void {
  const maxX = srcW - 1;
  const acc = new Array<number>(channels);
  for (let x = 0; x < outW; x++) {
    for (let y = 0; y < outH; y++) {
      acc.fill(0);
      let sum = 0;
      const start = w.start[y];
      const ci = y * w.filterLength;
      for (let i = 0; i < w.filterLength; i++) {
        const coeff = w.coeffs[ci + i];
        if (coeff !== 0) {
          const xi = clampIdx(start + i, maxX);
          for (let c = 0; c < channels; c++) acc[c] += coeff * read(x, xi, c);
          sum += coeff;
        }
      }
      for (let c = 0; c < channels; c++) write(x, y, c, Math.trunc(acc[c] / sum));
    }
  }
}

function resize8x4(input: Img8x4, width: number, height: number, sx: number, sy: number): Img8x4 {
  const srcW = dx(input.rect);
  const srcH = dy(input.rect);
  const temp = newImage('RGBA', srcH, width);
  const result = newImage('RGBA', width, height);
  const nrgba = input.kind === 'NRGBA';
  const tmp = [0, 0, 0, 0];
  let lastRow = -1;
  let lastXi = -1;
  const w1 = createWeights(width, sx, 256);
  pass(
    srcH,
    width,
    srcW,
    4,
    w1,
    (row, xi, c) => {
      const i = input.off + row * input.stride + xi * 4;
      if (!nrgba) return input.pix[i + c];
      if (row !== lastRow || xi !== lastXi) {
        const a = input.pix[i + 3];
        tmp[0] = Math.trunc((input.pix[i] * a) / 0xff);
        tmp[1] = Math.trunc((input.pix[i + 1] * a) / 0xff);
        tmp[2] = Math.trunc((input.pix[i + 2] * a) / 0xff);
        tmp[3] = a;
        lastRow = row;
        lastXi = xi;
      }
      return tmp[c];
    },
    (x, y, c, v) => {
      temp.pix[y * temp.stride + x * 4 + c] = clamp8(v);
    },
  );
  const w2 = createWeights(height, sy, 256);
  pass(
    width,
    height,
    srcH,
    4,
    w2,
    (row, xi, c) => temp.pix[row * temp.stride + xi * 4 + c],
    (x, y, c, v) => {
      result.pix[y * result.stride + x * 4 + c] = clamp8(v);
    },
  );
  return result;
}

function resize16x4(input: Img16x4, width: number, height: number, sx: number, sy: number): Img16x4 {
  const srcW = dx(input.rect);
  const srcH = dy(input.rect);
  const temp = newImage16('RGBA64', srcH, width);
  const result = newImage16('RGBA64', width, height);
  const n = input.kind === 'NRGBA64';
  const w1 = createWeights(width, sx, 65536);
  pass(
    srcH,
    width,
    srcW,
    4,
    w1,
    (row, xi, c) => {
      const i = input.off + row * input.stride + xi * 4;
      if (!n || c === 3) return input.pix[i + c];
      return Math.trunc((input.pix[i + c] * input.pix[i + 3]) / 0xffff);
    },
    (x, y, c, v) => {
      temp.pix[y * temp.stride + x * 4 + c] = clamp16(v);
    },
  );
  resize16Second(temp, result, srcH, height, sy);
  return result;
}

function resize16Second(temp: Img16x4, result: Img16x4, srcH: number, height: number, sy: number) {
  const w2 = createWeights(height, sy, 65536);
  pass(
    dx(result.rect),
    height,
    srcH,
    4,
    w2,
    (row, xi, c) => temp.pix[row * temp.stride + xi * 4 + c],
    (x, y, c, v) => {
      result.pix[y * result.stride + x * 4 + c] = clamp16(v);
    },
  );
}

function resizeGeneric(input: GoImage, width: number, height: number, sx: number, sy: number): Img16x4 {
  const srcW = dx(input.rect);
  const srcH = dy(input.rect);
  const temp = newImage16('RGBA64', srcH, width);
  const result = newImage16('RGBA64', width, height);
  const px = new Uint32Array(4);
  let lastRow = -1;
  let lastXi = -1;
  const w1 = createWeights(width, sx, 65536);
  pass(
    srcH,
    width,
    srcW,
    4,
    w1,
    (row, xi, c) => {
      if (row !== lastRow || xi !== lastXi) {
        at(input, xi + input.rect.minX, row + input.rect.minY, px);
        lastRow = row;
        lastXi = xi;
      }
      return px[c];
    },
    (x, y, c, v) => {
      temp.pix[y * temp.stride + x * 4 + c] = clamp16(v);
    },
  );
  resize16Second(temp, result, srcH, height, sy);
  return result;
}

function resizeGray(input: ImgGray, width: number, height: number, sx: number, sy: number): ImgGray {
  const srcW = dx(input.rect);
  const srcH = dy(input.rect);
  const temp = newImage('Gray', srcH, width);
  const result = newImage('Gray', width, height);
  pass(
    srcH,
    width,
    srcW,
    1,
    createWeights(width, sx, 256),
    (row, xi) => input.pix[input.off + row * input.stride + xi],
    (x, y, _c, v) => {
      temp.pix[y * temp.stride + x] = clamp8(v);
    },
  );
  pass(
    width,
    height,
    srcH,
    1,
    createWeights(height, sy, 256),
    (row, xi) => temp.pix[row * temp.stride + xi],
    (x, y, _c, v) => {
      result.pix[y * result.stride + x] = clamp8(v);
    },
  );
  return result;
}

function resizeGray16(input: ImgGray16, width: number, height: number, sx: number, sy: number): ImgGray16 {
  const srcW = dx(input.rect);
  const srcH = dy(input.rect);
  const temp = newImage16('Gray16', srcH, width);
  const result = newImage16('Gray16', width, height);
  pass(
    srcH,
    width,
    srcW,
    1,
    createWeights(width, sx, 65536),
    (row, xi) => input.pix[input.off + row * input.stride + xi],
    (x, y, _c, v) => {
      temp.pix[y * temp.stride + x] = clamp16(v);
    },
  );
  pass(
    width,
    height,
    srcH,
    1,
    createWeights(height, sy, 65536),
    (row, xi) => temp.pix[row * temp.stride + xi],
    (x, y, _c, v) => {
      result.pix[y * result.stride + x] = clamp16(v);
    },
  );
  return result;
}

/**
 * nfnt's imageYCbCrToYCC: expands chroma by replication using offsets relative
 * to the (sub)image origin — which, for odd crop origins, differs from Go's
 * own YCbCr.At(). Reproduced deliberately.
 */
function yccFromYCbCr(m: ImgYCbCr): Uint8Array {
  const w = dx(m.rect);
  const h = dy(m.rect);
  const pix = new Uint8Array(w * h * 3);
  const cx: Record<SubsampleRatio, (x: number) => number> = {
    '444': (x) => x,
    '422': (x) => x >> 1,
    '420': (x) => x >> 1,
    '440': (x) => x,
    '411': (x) => x >> 2,
    '410': (x) => x >> 2,
  };
  const cy: Record<SubsampleRatio, (y: number) => number> = {
    '444': (y) => y,
    '422': (y) => y,
    '420': (y) => y >> 1,
    '440': (y) => y >> 1,
    '411': (y) => y,
    '410': (y) => y >> 1,
  };
  const fx = cx[m.ratio];
  const fy = cy[m.ratio];
  let off = 0;
  for (let y = 0; y < h; y++) {
    const yy = m.yOff + y * m.yStride;
    const cyy = m.cOff + fy(y) * m.cStride;
    for (let x = 0; x < w; x++) {
      const ci = cyy + fx(x);
      pix[off] = m.y[yy + x];
      pix[off + 1] = m.cb[ci];
      pix[off + 2] = m.cr[ci];
      off += 3;
    }
  }
  return pix;
}

function resizeYCbCr(input: ImgYCbCr, width: number, height: number, sx: number, sy: number): ImgYCbCr {
  const srcW = dx(input.rect);
  const srcH = dy(input.rect);
  const src = yccFromYCbCr(input);
  const temp = new Uint8Array(srcH * width * 3); // rect (0,0)-(srcH,width), stride 3*srcH
  const res = new Uint8Array(width * height * 3);
  pass(
    srcH,
    width,
    srcW,
    3,
    createWeights(width, sx, 256),
    (row, xi, c) => src[row * srcW * 3 + xi * 3 + c],
    (x, y, c, v) => {
      temp[y * srcH * 3 + x * 3 + c] = clamp8(v);
    },
  );
  pass(
    width,
    height,
    srcH,
    3,
    createWeights(height, sy, 256),
    (row, xi, c) => temp[row * srcH * 3 + xi * 3 + c],
    (x, y, c, v) => {
      res[y * width * 3 + x * 3 + c] = clamp8(v);
    },
  );
  // ycc.YCbCr() with the 4:4:4 result ratio.
  const out = newYCbCr(rect(0, 0, width, height), '444');
  for (let i = 0, j = 0; i < width * height; i++, j += 3) {
    out.y[i] = res[j];
    out.cb[i] = res[j + 1];
    out.cr[i] = res[j + 2];
  }
  return out;
}

/** resize.Resize(width, height, img, resize.Bilinear) */
export function resize(width: number, height: number, img: GoImage): GoImage {
  const w0 = dx(img.rect);
  const h0 = dy(img.rect);
  const scaleX = w0 / width;
  const scaleY = h0 / height;
  if (width === w0 && height === h0) return img;
  if (w0 <= 0 || h0 <= 0) return img;
  switch (img.kind) {
    case 'RGBA':
    case 'NRGBA':
      return resize8x4(img, width, height, scaleX, scaleY);
    case 'YCbCr':
      return resizeYCbCr(img, width, height, scaleX, scaleY);
    case 'RGBA64':
    case 'NRGBA64':
      return resize16x4(img, width, height, scaleX, scaleY);
    case 'Gray':
      return resizeGray(img, width, height, scaleX, scaleY);
    case 'Gray16':
      return resizeGray16(img, width, height, scaleX, scaleY);
    default:
      return resizeGeneric(img, width, height, scaleX, scaleY);
  }
}

/** resize.Thumbnail(maxWidth, maxHeight, img, resize.Bilinear) */
export function thumbnail(maxWidth: number, maxHeight: number, img: GoImage): GoImage {
  const origWidth = dx(img.rect);
  const origHeight = dy(img.rect);
  let newWidth = origWidth;
  let newHeight = origHeight;
  if (maxWidth >= origWidth && maxHeight >= origHeight) return img;
  if (origWidth > maxWidth) {
    newHeight = Math.trunc((origHeight * maxWidth) / origWidth);
    if (newHeight < 1) newHeight = 1;
    newWidth = maxWidth;
  }
  if (newHeight > maxHeight) {
    newWidth = Math.trunc((newWidth * maxHeight) / newHeight);
    if (newWidth < 1) newWidth = 1;
    newHeight = maxHeight;
  }
  return resize(newWidth, newHeight, img);
}
