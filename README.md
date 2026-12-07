# Flag Icon

Turn any flag image into a 14 × 14 circular icon with a grey border, right in your browser.

Flag Icon is a static web page: choose or drop a PNG or JPEG and it immediately shows two
icons, one cropped from the center of the flag and one from the left (hoist) side, which
suits flags like Ohio's ![Ohio flagicon](img/oh-left.png "Left-aligned Ohio Flagicon")
whose design sits near the flagpole. Download either one as `<name>-center.png` or
`<name>-left.png`.

Everything runs on your device. No image is uploaded anywhere; the only network requests
are for the page itself and its Google Fonts.

This replaces the original Go command-line tool, which is kept in [`legacy/`](legacy/) as
the reference implementation. The web version reproduces its output pixel for pixel (see
[Compatibility with the Go tool](#compatibility-with-the-go-tool)).

## Development

Requires Node.js 22 or newer.

```sh
npm ci
npm run dev        # local dev server
npm test           # unit + legacy pixel-regression tests (Vitest)
npm run build      # static site in dist/
npm run preview    # serve dist/ locally
npm run test:e2e   # browser tests (Playwright: Chromium, Firefox, WebKit, mobile)
```

The first `npm run test:e2e` needs browsers: `npx playwright install chromium firefox webkit`.

## Deploying

`npm run build` writes a fully static site to `dist/` with relative asset paths, so it can
be served from any host and any sub-path. There is no server code.

- **GitHub Pages:** `.github/workflows/pages.yml` tests, builds and deploys on every push to
  `master`. Enable it once under *Settings → Pages → Build and deployment → Source: GitHub
  Actions*.
- **Cloudflare Pages / Netlify / any static host:** build command `npm run build`, output
  directory `dist`.

## How it works

`src/engine/` is a standalone, DOM-free TypeScript port of the legacy pipeline:

1. **Decode** (`png.ts`, `jpeg.ts`) into the same Go image type the Go tool saw
   (`*image.RGBA`, `NRGBA`, `Gray`, `YCbCr` 4:2:0, `Paletted`, 16-bit types, …). The type
   matters because the Go resizer rounds differently for each one. The JPEG decoder is a port
   of Go's `image/jpeg`, including its integer IDCT.
2. **Crop** to a `min(width, height)` square, centered or anchored top-left
   (`oliamb/cutter`).
3. **Resize** with `nfnt/resize`'s `Thumbnail(14, 14, …, Bilinear)` (`resize.ts`). Sources
   already 14 px or smaller are not upscaled and keep the Go tool's original placement.
4. **Compose** (`compose.ts`): draw through gg's circular clip centered at (7, 7) with radius
   7, then stroke the same circle in `#808080` at 2 px while the clip is active (so about
   1 px shows). The clip mask and stroke coverage come from gg's own rasterizer, recorded
   in `geometry.ts` by `legacy/tools/geometry/gen.sh`, and are applied with gg's exact
   integer compositing.
5. **Encode** as a transparent RGBA PNG, converting from premultiplied alpha the way Go's
   PNG encoder does.

The page (`index.html`, `src/main.ts`, `src/styles.css`) runs the engine in a Web Worker
and previews the actual encoded PNGs. No Canvas drawing is used for output pixels.

## Compatibility with the Go tool

`fixtures/inputs/` holds 42 test images: landscape, portrait, square, odd and even sizes,
tiny sources (1×1 up to 14×20), sharp diagonals, fine emblems, alpha, palette (1/2/8-bit,
with and without transparency), grayscale (8/16-bit, with transparency and alpha), 16-bit
RGB/RGBA, interlaced PNGs and baseline, progressive, 4:2:0, 4:2:2, 4:4:4 and grayscale
JPEGs. `npm test` compares all 196 decoded RGBA values of every output against two sets of
goldens produced by the Go tool:

| Golden set | Produced by | Result |
| --- | --- | --- |
| `fixtures/golden-release/` | the original release binary (`legacy/bin/`, built Feb 2018 with Go 1.10) | 84/84 identical |
| `fixtures/golden-go1.26/` | `legacy/flagicon.go` rebuilt today (versions in `VERSIONS.txt`) | 84/84 identical |

The two Go builds disagree with each other in two places, and the web app follows the
**release binary** by default since that is what made existing icons:

- **Centered crops with an odd short side.** The `cutter` version in the 2018 build cut a
  square one pixel smaller (e.g. 8×8 instead of 9×9 for a 15×9 source); this was fixed
  upstream in May 2018. The difference can be large for small sources.
- **JPEG decoding.** Go replaced its IDCT after 1.10, which changes some decoded samples by 1.
  After resizing this shows up as ±1 on a few icon pixels.

The engine supports both (`generateIcons(bytes, 'go1.26')`), and both are tested.
Regenerate the goldens with `legacy/make-goldens.sh` (needs Go and Linux x86-64 for the
release binary).

Not covered by the goldens: CMYK/YCCK JPEGs and Adobe RGB JPEGs (ported but untested
against Go), and inputs over 64 megapixels, which the web app refuses to protect browser
memory.

## Project layout

```
index.html, src/        the web page
src/engine/             image engine (no DOM)
tests/                  Vitest unit and pixel-regression tests
e2e/                    Playwright browser tests
fixtures/               test inputs and Go-generated golden icons
legacy/                 original Go source, release binary and fixture tools
LICENSES/               notices for ported code
```

## License

MIT, see [LICENSE.md](LICENSE.md). Ported code keeps its original notices in
[`LICENSES/`](LICENSES/): Go (BSD), nfnt/resize (ISC), gg (MIT), oliamb/cutter (MIT),
FreeType-Go (FTL), and the MPEG Software Simulation Group IDCT.
