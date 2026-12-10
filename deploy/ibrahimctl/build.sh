#!/bin/sh
# Builds ibrahimctl for every supported machine into dist/, with the checksums file
# install.sh verifies against and a copy of install.sh pointed at the release host.
#
#   VERSION=1.0.0 IBRAHIMCTL_BASE_URL=https://github.com/<org>/<repo>/releases/download/ibrahimctl-1.0.0 ./build.sh
#
# The charts and ClickHouse config are embedded from ../helm and ../clickhouse, so a
# binary always installs the chart of the commit it was built from.
set -eu
cd "$(dirname "$0")/.."
VERSION="${VERSION:-dev}"
OUT="ibrahimctl/dist"
rm -rf "$OUT" && mkdir -p "$OUT"
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do
  os="${target%/*}"; arch="${target#*/}"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -X main.version=$VERSION" -o "$OUT/ibrahimctl-$os-$arch" ./ibrahimctl
done
( cd "$OUT" && if command -v sha256sum >/dev/null 2>&1; then sha256sum ibrahimctl-*; else shasum -a 256 ibrahimctl-*; fi > checksums.txt )
if [ -n "${IBRAHIMCTL_BASE_URL:-}" ]; then
  sed "s|__IBRAHIMCTL_BASE_URL__|${IBRAHIMCTL_BASE_URL%/}|" ibrahimctl/install.sh > "$OUT/install.sh"
else
  cp ibrahimctl/install.sh "$OUT/install.sh"
  echo "note: IBRAHIMCTL_BASE_URL not set — dist/install.sh needs it in the environment at run time"
fi
ls -l "$OUT"
