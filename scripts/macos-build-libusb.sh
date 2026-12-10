#!/usr/bin/env bash
# Build libusb for macOS from source, targeting MACOSX_DEPLOYMENT_TARGET.
#
# Homebrew's libusb bottle is built for the runner's own macOS (26 on current
# arm64 runners), and bundling it raises the prebuild's minimum to match.
# libusb stays a separate dylib (LGPL), bundled next to libhamlib.
#
# Usage: scripts/macos-build-libusb.sh <deps-dir>
# Prints a PKG_CONFIG_PATH=... line for the caller's environment.
set -euo pipefail

DEPS_DIR="${1:?deps dir required}"
: "${MACOSX_DEPLOYMENT_TARGET:=14.0}"
export MACOSX_DEPLOYMENT_TARGET

LIBUSB_VERSION="1.0.30"
LIBUSB_SHA256="fea36f34f9156400209595e300840767ab1a385ede1dc7ee893015aea9c6dbaf"

mkdir -p "$DEPS_DIR"
DEPS_DIR="$(cd "$DEPS_DIR" && pwd)"
PREFIX="$DEPS_DIR/libusb"
SRC="$DEPS_DIR/src"
mkdir -p "$SRC"
export SDKROOT="${SDKROOT:-$(xcrun --show-sdk-path)}"

if [ ! -f "$PREFIX/lib/libusb-1.0.dylib" ]; then
  TARBALL="$SRC/libusb-$LIBUSB_VERSION.tar.bz2"
  if [ ! -f "$TARBALL" ] || ! echo "$LIBUSB_SHA256  $TARBALL" | shasum -a 256 -c - >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$TARBALL.tmp" \
      "https://github.com/libusb/libusb/releases/download/v$LIBUSB_VERSION/libusb-$LIBUSB_VERSION.tar.bz2"
    echo "$LIBUSB_SHA256  $TARBALL.tmp" | shasum -a 256 -c - >&2
    mv "$TARBALL.tmp" "$TARBALL"
  fi
  BUILD="$SRC/libusb-build"
  rm -rf "$BUILD" && mkdir -p "$BUILD"
  tar -xjf "$TARBALL" -C "$BUILD" --strip-components=1
  (
    cd "$BUILD"
    ./configure --prefix="$PREFIX" --enable-shared --disable-static \
      CFLAGS="-O2 -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" >&2
    make -j"$(sysctl -n hw.ncpu)" >&2
    make install >&2
  )
fi

echo "PKG_CONFIG_PATH=$PREFIX/lib/pkgconfig"
