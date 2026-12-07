/**
 * The legacy flagicon pipeline: crop (oliamb/cutter), thumbnail (nfnt/resize),
 * then gg's clipped draw and 2px #808080 stroke onto a 14x14 RGBA canvas.
 */
import { CLIP_MASK, STROKE_SPANS } from './geometry';
import { type GoImage, at, dx, dy, rect, subImage } from './goimage';
import { thumbnail } from './resize';

export const ICON_SIZE = 14;

export type Alignment = 'center' | 'left';

/**
 * Which build of the legacy tool to reproduce.
 * - `release`: the original release binaries (Feb 2018, Go 1.10, cutter before
 *   its 2018-05 fix). These made the existing icons, so this is the default.
 * - `go1.26`: flagicon.go rebuilt today against current module versions.
 * They differ for centered crops with an odd short side, and slightly for JPEGs.
 */
export type LegacyProfile = 'release' | 'go1.26';

/** cutter.Crop to a min(w, h) square: Centered mode, or the TopLeft default. */
export function cropSquare(img: GoImage, align: Alignment, profile: LegacyProfile = 'release'): GoImage {
  const b = img.rect;
  const w = dx(b);
  const h = dy(b);
  if (w === h) return img;
  const side = Math.min(w, h);
  let cr;
  if (align === 'center') {
    // centeredMin uses Dx()/2, Dy()/2 (not offset by Min) — fine for decoded images at (0,0).
    const cx = Math.trunc(w / 2);
    const cy = Math.trunc(h / 2);
    // maxBounds/computeSize don't shrink a fixed-size request; the crop is then intersected with the bounds.
    const half = Math.trunc(side / 2);
    const x0 = cx - half;
    const y0 = cy - half;
    // cutter before e6bbe48 (2018-05-27) used (center - side/2, center + side/2),
    // which drops a pixel when side is odd. The release binaries have that behavior.
    cr = profile === 'release' ? rect(x0, y0, cx + half, cy + half) : rect(x0, y0, x0 + side, y0 + side);
  } else {
    cr = rect(b.minX, b.minY, b.minX + side, b.minY + side);
  }
  return subImage(img, cr);
}

/**
 * dc.DrawImageAnchored(img, 7, 7, 0.5, 0.5) through the circular clip, then the
 * border stroke. Returns gg's premultiplied RGBA canvas (14*14*4 bytes).
 */
export function composeIcon(thumb: GoImage): Uint8Array {
  const N = ICON_SIZE;
  const dst = new Uint8Array(N * N * 4);
  const w = dx(thumb.rect);
  const h = dy(thumb.rect);
  // Anchor math: x -= int(ax * w). The source keeps its own bounds origin, so a
  // sub-image (uncropped tiny input) lands offset by its Min, as in Go.
  const tx = 7 - Math.trunc(0.5 * w);
  const ty = 7 - Math.trunc(0.5 * h);
  const px = new Uint32Array(4);
  // x/image/draw BiLinear with a pure integer translation is an exact copy; with
  // a DstMask it takes the generic path: src.At().RGBA() scaled by the mask.
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const sx = x - tx;
      const sy = y - ty;
      const r = thumb.rect;
      if (sx < r.minX || sy < r.minY || sx >= r.maxX || sy >= r.maxY) continue;
      at(thumb, sx, sy, px);
      const ma = CLIP_MASK[y * N + x] * 0x101;
      const i = (y * N + x) * 4;
      // dst is still transparent here, so Over reduces to the masked source.
      for (let c = 0; c < 4; c++) dst[i + c] = Math.floor((px[c] * ma) / 0xffff) >>> 8;
    }
  }
  strokeBorder(dst);
  return dst;
}

/** gg's patternPainter applying the recorded stroke spans with the clip mask. */
function strokeBorder(pix: Uint8Array): void {
  const N = ICON_SIZE;
  const m = 0xffff;
  const c16 = 0x8080; // #808080 as 16-bit
  const ca = 0xffff;
  for (const [y, x0r, x1r, alpha] of STROKE_SPANS) {
    if (y < 0) continue;
    if (y >= N) return;
    const x0 = Math.max(x0r, 0);
    const x1 = Math.min(x1r, N);
    for (let x = x0; x < x1; x++) {
      const ma = Math.floor((alpha * CLIP_MASK[y * N + x]) / 255);
      if (ma === 0) continue;
      const i = (y * N + x) * 4;
      const a = (m - Math.floor((ca * ma) / m)) * 0x101;
      for (let c = 0; c < 3; c++) {
        pix[i + c] = (Math.floor((pix[i + c] * a + c16 * ma) / m) >>> 8) & 0xff;
      }
      pix[i + 3] = (Math.floor((pix[i + 3] * a + ca * ma) / m) >>> 8) & 0xff;
    }
  }
}

/** Go's png encoder conversion from premultiplied RGBA to the stored NRGBA. */
export function premultipliedToStraight(pix: Uint8Array): Uint8Array {
  const out = new Uint8Array(pix.length);
  const m = 0x101 * 0xffff;
  for (let i = 0; i < pix.length; i += 4) {
    const a = pix[i + 3];
    if (a === 0) continue;
    if (a === 0xff) {
      out.set(pix.subarray(i, i + 4), i);
      continue;
    }
    const a16 = a * 0x101;
    for (let c = 0; c < 3; c++) out[i + c] = (Math.floor((pix[i + c] * m) / a16) >>> 8) & 0xff;
    out[i + 3] = a;
  }
  return out;
}

/** Full legacy pipeline on a decoded image; returns straight-alpha RGBA (14x14). */
export function renderIcon(img: GoImage, align: Alignment, profile: LegacyProfile = 'release'): Uint8Array {
  const cropped = cropSquare(img, align, profile);
  const thumb = thumbnail(ICON_SIZE, ICON_SIZE, cropped);
  return premultipliedToStraight(composeIcon(thumb));
}
