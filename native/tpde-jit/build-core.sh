#!/usr/bin/env bash
# Build Exocomp Zero-LLVM Direct TPDE Core JIT (`exocomp-jit-core`)
# ZERO LLVM headers, ZERO libLLVM, ZERO CMake!
# Works on Linux x86-64 and native macOS Apple Silicon (MAP_JIT + x18).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
TPDE_DIR="$ROOT_DIR/.cache/tpde"
BUILD_DIR="$SCRIPT_DIR/build"
GEN_DIR="$BUILD_DIR/gen"
OBJ_DIR="$BUILD_DIR/obj-core"
OUT_BIN="$BUILD_DIR/exocomp-jit-core"

mkdir -p "$GEN_DIR/fadec" "$GEN_DIR/disarm" "$OBJ_DIR"

# 1. Ensure TPDE checkout + Darwin ARM64 MAP_JIT patch
if [[ ! -d "$TPDE_DIR/tpde" ]]; then
  echo "[tpde-core] Cloning tpde2/tpde into $TPDE_DIR..."
  mkdir -p "$(dirname "$TPDE_DIR")"
  git clone --depth 1 https://github.com/tpde2/tpde.git "$TPDE_DIR"
  git -C "$TPDE_DIR" submodule update --init --depth 1 deps/fadec deps/disarm
fi

if ! grep -q "MAP_JIT" "$TPDE_DIR/tpde/src/ElfMapper.cpp"; then
  echo "[tpde-core] Applying tpde-darwin-arm64.patch..."
  git -C "$TPDE_DIR" apply "$SCRIPT_DIR/tpde-darwin-arm64.patch"
fi

# 2. Pick Python >= 3.10 (needed by disarm/parse.py on macOS)
PY="python3"
for cand in /opt/homebrew/bin/python3 /usr/local/bin/python3 python3.13 python3.12 python3.11 python3.10 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c 'import sys; assert sys.version_info >= (3, 10)' >/dev/null 2>&1; then
      PY="$cand"
      break
    fi
  fi
done

# 3. Detect host arch & C/C++ compiler
UNAME_M="$(uname -m)"
if [[ "$UNAME_M" == "arm64" || "$UNAME_M" == "aarch64" ]]; then
  HOST_ARCH="arm64"
else
  HOST_ARCH="x64"
fi
CC_BIN="${CC:-clang}"
CXX_BIN="${CXX:-clang++}"
if ! command -v "$CXX_BIN" >/dev/null 2>&1; then
  CC_BIN="gcc"
  CXX_BIN="g++"
fi

# 4. Generate fadec & disarm encoder tables (pure Python, zero LLVM! ElfMapper includes both headers.)
if [[ ! -f "$GEN_DIR/fadec/fadec-encode2-public.inc" ]]; then
  echo "[tpde-core] Generating fadec x86-64 encoder tables..."
  "$PY" "$TPDE_DIR/deps/fadec/parseinstrs.py" encode2 "$TPDE_DIR/deps/fadec/instrs.txt" \
    "$GEN_DIR/fadec/fadec-encode2-public.inc" "$GEN_DIR/fadec/fadec-encode2-private.inc" --64
fi
if [[ ! -f "$GEN_DIR/disarm/disarm64-public.inc" ]]; then
  echo "[tpde-core] Generating disarm ARM64 encoder tables..."
  "$PY" "$TPDE_DIR/deps/disarm/parse.py" \
    "$GEN_DIR/disarm/disarm64-public.inc" \
    "$GEN_DIR/disarm/disarm64-private.inc" \
    "$TPDE_DIR/deps/disarm/desc.txt" \
    --features all --feature-desc "$TPDE_DIR/deps/disarm/feat.txt" --encode-in-header
fi

INCLUDES=(
  -I"$TPDE_DIR/tpde/include"
  -I"$TPDE_DIR/deps/fadec"
  -I"$TPDE_DIR/deps/disarm"
  -I"$GEN_DIR/fadec"
  -I"$GEN_DIR/disarm"
)
CXXFLAGS=(-std=c++20 -O3 -fno-exceptions -fno-rtti -Wall -Wno-unused-parameter -Wno-missing-field-initializers "${INCLUDES[@]}")
CFLAGS=(-O3 "${INCLUDES[@]}")

# 5. Compile ONLY the 9 TPDE core .cpp files + arch FunctionWriter + fadec/disarm (ZERO LLVM!)
TPDE_SRCS=(
  "$TPDE_DIR/tpde/src/Assembler.cpp"
  "$TPDE_DIR/tpde/src/AssemblerElf.cpp"
  "$TPDE_DIR/tpde/src/base.cpp"
  "$TPDE_DIR/tpde/src/ElfMapper.cpp"
  "$TPDE_DIR/tpde/src/FunctionWriter.cpp"
  "$TPDE_DIR/tpde/src/StringTable.cpp"
  "$TPDE_DIR/tpde/src/ValueAssignment.cpp"
  "$TPDE_DIR/tpde/src/util/SmallVector.cpp"
)
if [[ "$HOST_ARCH" == "x64" ]]; then
  TPDE_SRCS+=("$TPDE_DIR/tpde/src/x64/FunctionWriterX64.cpp")
else
  TPDE_SRCS+=("$TPDE_DIR/tpde/src/arm64/FunctionWriterA64.cpp")
fi

OBJS=()
echo "[tpde-core] Compiling TPDE core ($HOST_ARCH, zero LLVM)..."
for src in "${TPDE_SRCS[@]}"; do
  base="$(basename "$src" .cpp)"
  obj="$OBJ_DIR/tpde_${base}.o"
  if [[ ! -f "$obj" || "$src" -nt "$obj" ]]; then
    "$CXX_BIN" "${CXXFLAGS[@]}" -c "$src" -o "$obj"
  fi
  OBJS+=("$obj")
done

if [[ "$HOST_ARCH" == "x64" ]]; then
  FOBJ="$OBJ_DIR/fadec_encode2.o"
  if [[ ! -f "$FOBJ" ]]; then
    "$CC_BIN" "${CFLAGS[@]}" -c "$TPDE_DIR/deps/fadec/encode2.c" -o "$FOBJ"
  fi
  OBJS+=("$FOBJ")
else
  DOBJ="$OBJ_DIR/disarm_encode.o"
  if [[ ! -f "$DOBJ" ]]; then
    "$CC_BIN" "${CFLAGS[@]}" -c "$TPDE_DIR/deps/disarm/encode.c" -o "$DOBJ"
  fi
  OBJS+=("$DOBJ")
fi

MAIN_OBJ="$OBJ_DIR/exocomp_jit_core.o"
"$CXX_BIN" "${CXXFLAGS[@]}" -c "$SCRIPT_DIR/exocomp_jit_core.cpp" -o "$MAIN_OBJ"
OBJS+=("$MAIN_OBJ")

echo "[tpde-core] Linking $OUT_BIN..."
"$CXX_BIN" -O2 "${OBJS[@]}" -lm -o "$OUT_BIN"
strip "$OUT_BIN" 2>/dev/null || true

ls -lh "$OUT_BIN"
echo "[tpde-core] Done! Zero-LLVM standalone binary ready at $OUT_BIN"
