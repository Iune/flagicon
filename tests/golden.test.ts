import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Alignment, type LegacyProfile, decodeImage, renderAlignment } from '../src/engine';
import { decodePng } from '../src/engine/png';
import { at } from '../src/engine/goimage';

const root = join(import.meta.dirname, '..', 'fixtures');
const inputs = readdirSync(join(root, 'inputs')).filter((f) => /\.(png|jpe?g)$/i.test(f)).sort();

/** Decoded golden as straight RGBA (Go wrote it as NRGBA / TCA8). */
function golden(profile: LegacyProfile, stem: string, align: Alignment): Uint8Array {
  const img = decodePng(readFileSync(join(root, `golden-${profile}`, `${stem}-${align}.png`)));
  if (img.kind === 'NRGBA') return img.pix;
  // Opaque goldens can't happen (corners are transparent), but stay general.
  const out = new Uint8Array(14 * 14 * 4);
  const px = new Uint32Array(4);
  for (let i = 0; i < 196; i++) {
    at(img, i % 14, Math.floor(i / 14), px);
    out.set([px[0] >> 8, px[1] >> 8, px[2] >> 8, px[3] >> 8], i * 4);
  }
  return out;
}

export function diff(a: Uint8Array, b: Uint8Array) {
  let pixels = 0;
  let maxErr = 0;
  for (let p = 0; p < 196; p++) {
    let d = 0;
    for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(a[p * 4 + c] - b[p * 4 + c]));
    if (d) pixels++;
    maxErr = Math.max(maxErr, d);
  }
  return { pixels, maxErr };
}

for (const profile of ['release', 'go1.26'] as const) {
  describe(`legacy parity with ${profile} build (all 196 RGBA pixels)`, () => {
    for (const file of inputs) {
      const stem = file.replace(/\.[^.]+$/, '');
      for (const align of ['center', 'left'] as const) {
        it(`${file} ${align}`, () => {
          const img = decodeImage(new Uint8Array(readFileSync(join(root, 'inputs', file))), profile);
          const got = renderAlignment(img, align, profile).rgba;
          expect(diff(got, golden(profile, stem, align))).toEqual({ pixels: 0, maxErr: 0 });
        });
      }
    }
  });
}
