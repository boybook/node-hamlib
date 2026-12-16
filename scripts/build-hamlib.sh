#!/usr/bin/env bash
# Fetch Hamlib at one commit and install it into a prefix.
#
# Runs the same way on Linux, macOS and Windows (MSYS2 MINGW64 shell).
# scripts/build-hamlib.js reads hamlib-source.json and calls this script;
# call that instead of this one.
#
# Usage: build-hamlib.sh <repository> <commit> <prefix> <workdir> [--minimal]
set -euo pipefail

REPO=${1:?repository required}
COMMIT=${2:?commit required}
PREFIX=${3:?prefix required}
WORK=${4:?work directory required}
MINIMAL=${5:-}

# Paths arrive from Windows Node.js as D:\..., which MSYS2 tools take as /d/...
if command -v cygpath >/dev/null 2>&1; then
  PREFIX=$(cygpath -u "$PREFIX")
  WORK=$(cygpath -u "$WORK")
fi

# Set by build-hamlib.js on Windows, where the MSYS2 login shell has reset
# PKG_CONFIG_PATH (e.g. to find the libusb from build-libusb.sh).
if [ -n "${HAMLIB_PKG_CONFIG_PATH:-}" ]; then
  export PKG_CONFIG_PATH="$HAMLIB_PKG_CONFIG_PATH${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
fi

# build-hamlib.js passes the git that Windows itself uses (Git for Windows):
# MSYS2's own git is optional there and its https transport is not always set up.
GIT=${GIT:-git}

LIBTOOLIZE=libtoolize
case "$(uname -s)" in Darwin*) LIBTOOLIZE=glibtoolize ;; esac

missing=()
command -v "$GIT" >/dev/null 2>&1 || missing+=("git")
for tool in autoconf automake "$LIBTOOLIZE" make pkg-config; do
  command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "Missing build tools: ${missing[*]}" >&2
  exit 1
fi

jobs=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)

SRC="$WORK/Hamlib"
rm -rf "$SRC"
mkdir -p "$SRC"
cd "$SRC"

echo "Fetching $REPO at $COMMIT"
"$GIT" init -q
"$GIT" remote add origin "$REPO"
for attempt in 1 2 3; do
  "$GIT" fetch -q --depth 1 origin "$COMMIT" && break
  [ "$attempt" -eq 3 ] && { echo "git fetch failed" >&2; exit 1; }
  echo "git fetch failed, retrying ($attempt)" >&2
  sleep 5
done
"$GIT" -c advice.detachedHead=false checkout -q FETCH_HEAD
head=$("$GIT" rev-parse HEAD)
case "$head" in
  "$COMMIT"*) ;;
  *) echo "Fetched $head, expected $COMMIT" >&2; exit 1 ;;
esac

if [ "$(uname -s)" = "Darwin" ]; then
  export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"
  echo "macOS deployment target: $MACOSX_DEPLOYMENT_TARGET"
fi

./bootstrap

configure_args=(
  "--prefix=$PREFIX"
  --enable-shared
  --disable-static
  --disable-dependency-tracking
)
if [ "$MINIMAL" = "--minimal" ]; then
  configure_args+=(
    --disable-winradio
    --without-cxx-binding
    --without-perl-binding
    --without-python-binding
    --without-tcl-binding
    --without-lua-binding
    --without-readline
    --without-xml-support
  )
fi

echo "./configure ${configure_args[*]}"
./configure "${configure_args[@]}"
make -j"$jobs"
make install

# Record what was built so later runs can skip an unchanged commit and the
# prebuild can name its Hamlib source.
printf 'repository=%s\ncommit=%s\n' "$REPO" "$head" > "$PREFIX/hamlib-source.txt"
echo "Installed Hamlib $head into $PREFIX"
