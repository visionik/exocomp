#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
CC="${CC:-cc}"

echo "[exocomp-jit] Building pure-C11 EXOJ trampoline ($CC -std=c11 -O3)..."
if [[ "$(uname -s)" == "Darwin" ]]; then
  "$CC" -std=c11 -O3 -Wall -Wextra -o "$DIR/exocomp-jit" "$DIR/exocomp_jit.c" -lm
else
  "$CC" -std=c11 -O3 -Wall -Wextra -o "$DIR/exocomp-jit" "$DIR/exocomp_jit.c" -lm
fi
ls -lh "$DIR/exocomp-jit"

if [[ "${1:-}" == "--with-native" || -f "$ROOT/dist/libexocomp.a" ]]; then
  if [[ -f "$ROOT/dist/libexocomp.a" ]]; then
    echo "[exocomp-jit] Building standalone pure-C11 exocomp-native (zero C++, zero TPDE)..."
    "$CC" -std=c11 -O3 -Wall -Wextra -I"$ROOT/dist" \
      -o "$DIR/exocomp-native" "$DIR/exocomp_native.c" "$ROOT/dist/libexocomp.a" -lm
    ls -lh "$DIR/exocomp-native"
  fi
fi
