#!/usr/bin/env bash
# Fail if any ELF file in a Linux prebuild directory needs a newer glibc or
# libstdc++ than the supported baseline, or asks for an executable stack.
# Usage: check-linux-prebuild.sh <dir> <max-glibc> <max-glibcxx>
set -euo pipefail

dir=${1:?usage: check-linux-prebuild.sh <dir> <max-glibc> <max-glibcxx>}
max_glibc=${2:?max glibc version required}
max_glibcxx=${3:?max GLIBCXX version required}

# True if version $1 is greater than version $2.
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

failures=0
checked=0
for f in "$dir"/*; do
  [ -f "$f" ] && ! [ -L "$f" ] || continue
  [ "$(head -c 4 "$f" | od -An -c | tr -d ' ')" = '177ELF' ] || continue
  checked=$((checked + 1))
  name=$(basename "$f")

  versions=$(readelf -V --wide "$f")
  glibc=$( { grep -oE 'GLIBC_[0-9]+(\.[0-9]+)+' <<<"$versions" || true; } | sed 's/GLIBC_//' | sort -uV | tail -1)
  glibcxx=$( { grep -oE 'GLIBCXX_[0-9]+(\.[0-9]+)+' <<<"$versions" || true; } | sed 's/GLIBCXX_//' | sort -uV | tail -1)
  stack=$(readelf -W -l "$f" | awk '/GNU_STACK/ {print $(NF-1)}')
  echo "$name: glibc ${glibc:-none}, libstdc++ ${glibcxx:-none}, GNU_STACK ${stack:-missing}"

  if [ -n "$glibc" ] && newer "$glibc" "$max_glibc"; then
    echo "::error::$name needs GLIBC_$glibc, newer than $max_glibc"; failures=$((failures + 1))
  fi
  if [ -n "$glibcxx" ] && newer "$glibcxx" "$max_glibcxx"; then
    echo "::error::$name needs GLIBCXX_$glibcxx, newer than $max_glibcxx"; failures=$((failures + 1))
  fi
  case "$stack" in
    *E*) echo "::error::$name asks for an executable stack"; failures=$((failures + 1)) ;;
  esac
done

if [ "$checked" -eq 0 ]; then
  echo "::error::No ELF files found in $dir"; exit 1
fi
if [ "$failures" -gt 0 ]; then
  exit 1
fi
echo "All $checked ELF files run on glibc $max_glibc with libstdc++ $max_glibcxx."
