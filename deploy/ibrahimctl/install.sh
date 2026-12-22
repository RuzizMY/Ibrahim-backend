#!/bin/sh
# ibrahimctl bootstrap — Linux and macOS.
#
#   curl -fsSL https://<release-host>/install.sh | sh -s -- plane install
#   curl -fsSL https://<release-host>/install.sh | sh -s -- kube join --url https://<api>/api/v1 --join-token ibrjoin_…
#
# Downloads the ibrahimctl binary for this machine, checks its sha256 against the
# release's checksums file, and runs it with the arguments given. With no arguments it
# only installs the binary.
#
# This script cannot be served by the control plane the way the agent installer is:
# it is what creates the plane. Host it with the release (IBRAHIMCTL_BASE_URL).
#
#   IBRAHIMCTL_BASE_URL   where the release files are: <base>/ibrahimctl-<os>-<arch> and
#                         <base>/checksums.txt (sha256sum format)
#   IBRAHIMCTL_BIN_DIR    where to put the binary (default /usr/local/bin, else ~/.local/bin)
#   IBRAHIMCTL_DIST_DIR   install from release files already on this machine instead of
#                         downloading them (a private repository: `gh release download`;
#                         or an air-gapped host). The checksum is verified all the same.
#
# POSIX sh on purpose: minimal images have no bash.
set -eu

BASE="${IBRAHIMCTL_BASE_URL:-__IBRAHIMCTL_BASE_URL__}"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

DIST="${IBRAHIMCTL_DIST_DIR:-}"
if [ -z "$DIST" ]; then
  case "$BASE" in
    https://*) ;;
    http://localhost*|http://127.0.0.1*) ;;
    __IBRAHIMCTL_*) die "this copy of install.sh was not published with a release — set IBRAHIMCTL_BASE_URL or IBRAHIMCTL_DIST_DIR" ;;
    *) die "IBRAHIMCTL_BASE_URL must be https:// — the binary it serves is run on your machine" ;;
  esac
  BASE="${BASE%/}"
fi

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) die "unsupported OS: $(uname -s) (Linux and macOS only)" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "unsupported CPU: $(uname -m)" ;;
esac
[ -n "$DIST" ] || command -v curl >/dev/null 2>&1 || die "curl is required"
if command -v sha256sum >/dev/null 2>&1; then SHA="sha256sum"
elif command -v shasum >/dev/null 2>&1; then SHA="shasum -a 256"
else die "sha256sum or shasum is required to verify the download"
fi

NAME="ibrahimctl-$OS-$ARCH"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

if [ -n "$DIST" ]; then
  say "Installing $NAME from $DIST"
  [ -f "$DIST/$NAME" ] || die "$DIST/$NAME not found"
  [ -f "$DIST/checksums.txt" ] || die "$DIST/checksums.txt not found"
  cp "$DIST/$NAME" "$DIST/checksums.txt" "$TMP/"
else
  say "Downloading $NAME"
  curl -fsSL "$BASE/$NAME" -o "$TMP/$NAME" || die "download failed: $BASE/$NAME"
  curl -fsSL "$BASE/checksums.txt" -o "$TMP/checksums.txt" || die "download failed: $BASE/checksums.txt"
fi

WANT="$(awk -v n="$NAME" '$2 == n || $2 == "*" n { print $1 }' "$TMP/checksums.txt" | head -n 1)"
[ -n "$WANT" ] || die "checksums.txt has no entry for $NAME"
GOT="$($SHA "$TMP/$NAME" | awk '{ print $1 }')"
[ "$WANT" = "$GOT" ] || die "checksum mismatch for $NAME (expected $WANT, got $GOT) — not installing it"

BIN_DIR="${IBRAHIMCTL_BIN_DIR:-/usr/local/bin}"
if [ ! -w "$BIN_DIR" ] && [ -z "${IBRAHIMCTL_BIN_DIR:-}" ]; then
  BIN_DIR="$HOME/.local/bin"
fi
mkdir -p "$BIN_DIR" || die "cannot create $BIN_DIR"
chmod 0755 "$TMP/$NAME"
mv "$TMP/$NAME" "$BIN_DIR/ibrahimctl" || die "cannot write $BIN_DIR/ibrahimctl (set IBRAHIMCTL_BIN_DIR, or run with sudo)"
say "Installed $BIN_DIR/ibrahimctl ($("$BIN_DIR/ibrahimctl" version))"

if [ $# -eq 0 ]; then
  echo "Next: ibrahimctl plane install"
  exit 0
fi
# The questions are read from the terminal by ibrahimctl itself (/dev/tty): under
# `curl | sh` stdin is this script, not the keyboard.
exec "$BIN_DIR/ibrahimctl" "$@"
