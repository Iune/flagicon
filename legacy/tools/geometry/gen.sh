#!/usr/bin/env bash
# Regenerates src/engine/geometry.ts by running gg's own clip and stroke
# rasterization (the same calls flagicon.go makes) and recording the result.
# gg keeps the mask and stroke spans private, so this copies gg v1.3.0 from
# the module cache into a temp dir and adds one exported helper.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
work=$(mktemp -d)
cd "$root/legacy" && go mod download github.com/fogleman/gg
src=$(go list -m -f '{{.Dir}}' github.com/fogleman/gg)
cp -r "$src" "$work/gg" && chmod -R u+w "$work/gg"
printf "module github.com/fogleman/gg\n" > "$work/gg/go.mod"
cp "$here/dump.go.txt" "$work/gg/flagicon_dump.go"
mkdir -p "$work/cmd" && cp "$here/main.go.txt" "$work/cmd/main.go"
cp "$root/legacy/go.mod" "$root/legacy/go.sum" "$work/cmd/"
cd "$work/cmd"
sed -i 's#^module .*#module geometrydump#' go.mod
go mod edit -replace github.com/fogleman/gg="$work/gg"
go run . > "$root/src/engine/geometry.ts"
echo "wrote src/engine/geometry.ts"
