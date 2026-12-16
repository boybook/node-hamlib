#!/usr/bin/env bash
# Build libusb from source at a pinned, checksummed release.
#
# macOS: Homebrew's libusb bottle is built for the runner's own macOS (26 on
#   current arm64 runners), and bundling it raises the prebuild's minimum to
#   match, so build it for MACOSX_DEPLOYMENT_TARGET instead.
# Windows (MSYS2 MINGW64 shell): gives the same libusb release as macOS,
#   independent of what the MSYS2 package repository carries that day.
#
# libusb stays a separate shared library (LGPL), bundled next to libhamlib.
#
# Usage: scripts/build-libusb.sh <deps-dir>
# Prints a PKG_CONFIG_PATH=... line for the caller's environment; all other
# output goes to stderr.
set -euo pipefail

DEPS_DIR="${1:?deps dir required}"
if command -v cygpath >/dev/null 2>&1; then
  DEPS_DIR="$(cygpath -u "$DEPS_DIR")"
fi

LIBUSB_VERSION="1.0.30"
LIBUSB_SHA256="fea36f34f9156400209595e300840767ab1a385ede1dc7ee893015aea9c6dbaf"

mkdir -p "$DEPS_DIR"
DEPS_DIR="$(cd "$DEPS_DIR" && pwd)"
PREFIX="$DEPS_DIR/libusb"
SRC="$DEPS_DIR/src"
mkdir -p "$SRC"

CFLAGS="-O2"
case "$(uname -s)" in
  Darwin*)
    : "${MACOSX_DEPLOYMENT_TARGET:=14.0}"
    export MACOSX_DEPLOYMENT_TARGET
    export SDKROOT="${SDKROOT:-$(xcrun --show-sdk-path)}"
    CFLAGS="$CFLAGS -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
    BUILT="$PREFIX/lib/libusb-1.0.dylib"
    ;;
  MINGW*|MSYS*)
    BUILT="$PREFIX/bin/libusb-1.0.dll"
    ;;
  *)
    BUILT="$PREFIX/lib/libusb-1.0.so"
    ;;
esac

sha256_ok() { # file
  if command -v sha256sum >/dev/null 2>&1; then
    echo "$LIBUSB_SHA256  $1" | sha256sum -c - >/dev/null 2>&1
  else
    echo "$LIBUSB_SHA256  $1" | shasum -a 256 -c - >/dev/null 2>&1
  fi
}

if [ ! -f "$BUILT" ]; then
  TARBALL="$SRC/libusb-$LIBUSB_VERSION.tar.bz2"
  if [ ! -f "$TARBALL" ] || ! sha256_ok "$TARBALL"; then
    curl -fsSL --retry 3 --retry-all-errors -o "$TARBALL.tmp" \
      "https://github.com/libusb/libusb/releases/download/v$LIBUSB_VERSION/libusb-$LIBUSB_VERSION.tar.bz2"
    sha256_ok "$TARBALL.tmp" || { echo "libusb $LIBUSB_VERSION checksum mismatch" >&2; exit 1; }
    mv "$TARBALL.tmp" "$TARBALL"
  fi
  BUILD="$SRC/libusb-build"
  rm -rf "$BUILD" && mkdir -p "$BUILD"
  tar -xjf "$TARBALL" -C "$BUILD" --strip-components=1
  jobs=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)
  (
    cd "$BUILD"
    ./configure --prefix="$PREFIX" --enable-shared --disable-static \
      CFLAGS="$CFLAGS" >&2
    make -j"$jobs" >&2
    make install >&2
  )
fi

echo "PKG_CONFIG_PATH=$PREFIX/lib/pkgconfig"
