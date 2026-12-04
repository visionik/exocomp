#!/usr/bin/env bash
# Fuse `dist/libexocomp.a` (Verin native C11, caps: none) + Zero-LLVM TPDE Core
# into ONE standalone native binary: `native/tpde-jit/build/exocomp-native`
# ZERO Node.js, ZERO libLLVM, ZERO WASM host, ZERO pipe IPC!
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
TPDE_DIR="$ROOT_DIR/.cache/tpde"
DIST_DIR="$ROOT_DIR/dist"
BUILD_DIR="$SCRIPT_DIR/build"
GEN_DIR="$BUILD_DIR/gen"
OBJ_DIR="$BUILD_DIR/obj-core"
OUT_BIN="$BUILD_DIR/exocomp-native"

# 1. Ensure TPDE core objects are built first
if [[ ! -f "$BUILD_DIR/exocomp-jit-core" ]]; then
  bash "$SCRIPT_DIR/build-core.sh"
fi

# 2. Ensure dist/libexocomp.a exists
if [[ ! -f "$DIST_DIR/libexocomp.a" || ! -f "$DIST_DIR/exocomp.h" ]]; then
  echo "[exocomp-native] Building dist/libexocomp.a via npm run build:dist..."
  (cd "$ROOT_DIR" && npm run build:dist)
fi

UNAME_M="$(uname -m)"
if [[ "$UNAME_M" == "arm64" || "$UNAME_M" == "aarch64" ]]; then
  HOST_ARCH="arm64"
else
  HOST_ARCH="x64"
fi
CXX_BIN="${CXX:-clang++}"
if ! command -v "$CXX_BIN" >/dev/null 2>&1; then
  CXX_BIN="g++"
fi

INCLUDES=(
  -I"$DIST_DIR"
  -I"$TPDE_DIR/tpde/include"
  -I"$TPDE_DIR/deps/fadec"
  -I"$TPDE_DIR/deps/disarm"
  -I"$GEN_DIR/fadec"
  -I"$GEN_DIR/disarm"
)
CXXFLAGS=(-std=c++20 -O2 -fno-exceptions -fno-rtti -Wall -Wno-unused-parameter -Wno-missing-field-initializers "${INCLUDES[@]}")

echo "[exocomp-native] Compiling exocomp_native.cpp ($HOST_ARCH, zero Node, zero LLVM)..."
NATIVE_OBJ="$OBJ_DIR/exocomp_native.o"
"$CXX_BIN" "${CXXFLAGS[@]}" -c "$SCRIPT_DIR/exocomp_native.cpp" -o "$NATIVE_OBJ"

TPDE_OBJS=(
  "$OBJ_DIR/tpde_Assembler.o"
  "$OBJ_DIR/tpde_AssemblerElf.o"
  "$OBJ_DIR/tpde_base.o"
  "$OBJ_DIR/tpde_ElfMapper.o"
  "$OBJ_DIR/tpde_FunctionWriter.o"
  "$OBJ_DIR/tpde_StringTable.o"
  "$OBJ_DIR/tpde_ValueAssignment.o"
  "$OBJ_DIR/tpde_SmallVector.o"
)
if [[ "$HOST_ARCH" == "x64" ]]; then
  TPDE_OBJS+=("$OBJ_DIR/tpde_FunctionWriterX64.o" "$OBJ_DIR/fadec_encode2.o")
else
  TPDE_OBJS+=("$OBJ_DIR/tpde_FunctionWriterA64.o" "$OBJ_DIR/disarm_encode.o")
fi

echo "[exocomp-native] Linking $OUT_BIN..."
"$CXX_BIN" -O2 "$NATIVE_OBJ" "${TPDE_OBJS[@]}" "$DIST_DIR/libexocomp.a" -lm -o "$OUT_BIN"
strip "$OUT_BIN" 2>/dev/null || true

ls -lh "$OUT_BIN"
echo "[exocomp-native] Done! Standalone native binary ready at $OUT_BIN"
