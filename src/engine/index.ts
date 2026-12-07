/**
 * DOM-independent flag icon engine. Reproduces the legacy Go `flagicon` tool:
 * decode -> square crop (center or left) -> 14x14 bilinear thumbnail ->
 * circular clip -> 2px #808080 border -> PNG.
 */
import { type Alignment, ICON_SIZE, type LegacyProfile, renderIcon } from './compose';
import { type GoImage, dx, dy } from './goimage';
import { decodeJpeg, isJpeg } from './jpeg';
import { ImageFormatError, decodePng, encodePngRGBA, isPng } from './png';

export { ICON_SIZE, ImageFormatError };
export type { Alignment, GoImage, LegacyProfile };

export interface Icon {
  align: Alignment;
  /** Straight (non-premultiplied) RGBA, ICON_SIZE x ICON_SIZE. */
  rgba: Uint8Array;
  png: Uint8Array;
}

export interface IconSet {
  width: number;
  height: number;
  /** True when both alignments give identical pixels (square sources). */
  square: boolean;
  center: Icon;
  left: Icon;
}

/** Decodes PNG or JPEG bytes into the Go image type the legacy tool would see. */
export function decodeImage(bytes: Uint8Array, profile: LegacyProfile = 'release'): GoImage {
  if (isPng(bytes)) return decodePng(bytes);
  if (isJpeg(bytes)) return decodeJpeg(bytes, profile === 'release' ? 'go1.10' : 'go1.26');
  throw new ImageFormatError('Unsupported file type. Use a PNG or JPEG image.');
}

export function renderAlignment(img: GoImage, align: Alignment, profile: LegacyProfile = 'release'): Icon {
  const rgba = renderIcon(img, align, profile);
  return { align, rgba, png: encodePngRGBA(rgba, ICON_SIZE, ICON_SIZE) };
}

export function generateIcons(bytes: Uint8Array, profile: LegacyProfile = 'release'): IconSet {
  const img = decodeImage(bytes, profile);
  const width = dx(img.rect);
  const height = dy(img.rect);
  const center = renderAlignment(img, 'center', profile);
  const left = renderAlignment(img, 'left', profile);
  const square = center.rgba.every((v, i) => v === left.rgba[i]);
  return { width, height, square, center, left };
}
