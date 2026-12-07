# Legacy Go tool

The original `flagicon` command-line tool, kept as the behavioral reference for the web app.

- `flagicon.go` — original source (unchanged). `go.mod`/`go.sum` pin today's module versions.
- `bin/flagicon-linux-amd64-2018` — the original release binary (Go 1.10, Feb 2018), moved
  from the old `dist/` folder. It produced the existing icons and is the default parity target.
- `make-goldens.sh` — regenerates `fixtures/golden-release/` and `fixtures/golden-go1.26/`.
- `tools/geometry/gen.sh` — regenerates `src/engine/geometry.ts` (gg's clip mask and stroke
  coverage) by running gg v1.3.0's own rasterizer.
- `../tools/make_fixtures.py` — regenerates the synthetic inputs in `fixtures/inputs/`.

Usage of the CLI itself: `flagicon [-l] [-o out.png] INPUT`.
