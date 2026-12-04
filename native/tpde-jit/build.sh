#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
JIT_DIR="$ROOT/native/tpde-jit"
TPDE_DIR="${TPDE_DIR:-$ROOT/.cache/tpde}"
BUILD_DIR="$JIT_DIR/build"
mkdir -p "$BUILD_DIR"

# 1. Ensure upstream tpde2/tpde + fadec/disarm submodules exist
if [ ! -d "$TPDE_DIR/tpde" ]; then
  mkdir -p "$(dirname "$TPDE_DIR")"
  git clone --depth 1 https://github.com/tpde2/tpde.git "$TPDE_DIR"
fi
if [ ! -f "$TPDE_DIR/deps/fadec/parseinstrs.py" ] || [ ! -f "$TPDE_DIR/deps/disarm/parse.py" ]; then
  git -C "$TPDE_DIR" submodule update --init --depth 1 deps/fadec deps/disarm
fi

# 2. Apply macOS Apple Silicon MAP_JIT + x18 reservation patch idempotently
if ! grep -q "MAP_JIT" "$TPDE_DIR/tpde/src/ElfMapper.cpp"; then
  echo "[tpde-jit] Applying tpde-darwin-arm64.patch..."
  git -C "$TPDE_DIR" apply "$JIT_DIR/tpde-darwin-arm64.patch"
fi

# 3. Discover LLVM & Clang matching host (Linux /usr/lib/llvm-* or macOS Homebrew llvm)
LLVM_CONFIG="${LLVM_CONFIG:-}"
if [ -z "$LLVM_CONFIG" ]; then
  for cand in \
    /opt/homebrew/opt/llvm@22/bin/llvm-config \
    /opt/homebrew/opt/llvm/bin/llvm-config \
    /usr/lib/llvm-22/bin/llvm-config \
    /usr/lib/llvm-21/bin/llvm-config \
    /usr/lib/llvm-20/bin/llvm-config \
    "$(command -v llvm-config 2>/dev/null || true)"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      LLVM_CONFIG="$cand"
      break
    fi
  done
fi
if [ -z "$LLVM_CONFIG" ]; then
  echo "ERROR: llvm-config not found. Set LLVM_CONFIG=/path/to/llvm-config" >&2
  exit 1
fi

LLVM_BIN="$("$LLVM_CONFIG" --bindir)"
LLVM_INC="$("$LLVM_CONFIG" --includedir)"
LLVM_LIB="$("$LLVM_CONFIG" --libdir)"
LLVM_VER="$("$LLVM_CONFIG" --version)"
CC_BIN="${CC_BIN:-$LLVM_BIN/clang}"
CXX_BIN="${CXX_BIN:-$LLVM_BIN/clang++}"
if [ ! -x "$CXX_BIN" ]; then
  CC_BIN="$(command -v clang)"
  CXX_BIN="$(command -v clang++)"
fi
ARCH="$(uname -m)"
OS="$(uname -s)"
echo "[tpde-jit] Host=$OS/$ARCH LLVM=$LLVM_VER CXX=$CXX_BIN"

LLVM_CXXFLAGS="$("$LLVM_CONFIG" --cxxflags | sed 's/-std=c++[0-9a-z]*//g; s/-fno-exceptions//g; s/-fno-rtti//g')"
LLVM_LDFLAGS="$("$LLVM_CONFIG" --ldflags)"
if [ "$OS" = "Darwin" ]; then
  LLVM_LIBS="-lLLVM -Wl,-rpath,$LLVM_LIB"
else
  LLVM_LIBS="$("$LLVM_CONFIG" --libs core irreader passes support targetparser bitreader analysis transformutils scalaropts) $("$LLVM_CONFIG" --system-libs)"
  # Prefer shared libLLVM if installed (much faster link!)
  if [ -f "$LLVM_LIB/libLLVM.so" ] || ls "$LLVM_LIB"/libLLVM-*.so >/dev/null 2>&1; then
    LLVM_LIBS="-lLLVM -Wl,-rpath,$LLVM_LIB"
  fi
fi

# 4. Generate fadec & disarm tables (pure Python 3.10+, <1s)
PYTHON_BIN="${PYTHON_BIN:-}"
if [ -z "$PYTHON_BIN" ]; then
  for pc in /opt/homebrew/bin/python3 python3.13 python3.12 python3.11 python3.10 python3; do
    if command -v "$pc" >/dev/null 2>&1; then
      if "$pc" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
        PYTHON_BIN="$pc"
        break
      fi
    fi
  done
fi
PYTHON_BIN="${PYTHON_BIN:-python3}"

mkdir -p "$BUILD_DIR/gen/fadec" "$BUILD_DIR/gen/disarm" "$BUILD_DIR/obj"
if [ ! -f "$BUILD_DIR/gen/fadec/fadec-encode2-public.inc" ]; then
  echo "[tpde-jit] Generating fadec encode2 tables..."
  "$PYTHON_BIN" "$TPDE_DIR/deps/fadec/parseinstrs.py" encode2 \
    "$TPDE_DIR/deps/fadec/instrs.txt" \
    "$BUILD_DIR/gen/fadec/fadec-encode2-public.inc" \
    "$BUILD_DIR/gen/fadec/fadec-encode2-private.inc" --64
fi
if [ ! -f "$BUILD_DIR/gen/disarm/disarm64-public.inc" ]; then
  echo "[tpde-jit] Generating disarm64 tables..."
  "$PYTHON_BIN" "$TPDE_DIR/deps/disarm/parse.py" \
    "$BUILD_DIR/gen/disarm/disarm64-public.inc" \
    "$BUILD_DIR/gen/disarm/disarm64-private.inc" \
    "$TPDE_DIR/deps/disarm/desc.txt" \
    --features all --feature-desc "$TPDE_DIR/deps/disarm/feat.txt" --encode-in-header
fi

COMMON_INC="-I$TPDE_DIR/tpde/include -I$TPDE_DIR/tpde-llvm/include -I$TPDE_DIR/tpde-llvm/src -I$TPDE_DIR/deps/fadec -I$TPDE_DIR/deps/disarm -I$BUILD_DIR/gen/fadec -I$BUILD_DIR/gen/disarm -I$BUILD_DIR/gen"
CXXFLAGS="-std=c++20 -O2 -fPIC -fno-exceptions -fno-rtti -DTPDE_ARCH_X86_64 -DTPDE_ARCH_AARCH64 -DTPDE_LLVM_X64 -DTPDE_LLVM_ARM64 -Wno-unused-parameter -Wno-missing-field-initializers"

# 5. Build fadec + disarm C objects
if [ ! -f "$BUILD_DIR/obj/fadec_encode2.o" ]; then
  "$CC_BIN" -std=c11 -O2 -fPIC -I"$TPDE_DIR/deps/fadec" -I"$BUILD_DIR/gen/fadec" -c "$TPDE_DIR/deps/fadec/encode2.c" -o "$BUILD_DIR/obj/fadec_encode2.o"
fi
if [ ! -f "$BUILD_DIR/obj/disarm_encode.o" ]; then
  "$CC_BIN" -std=c11 -O2 -fPIC -I"$TPDE_DIR/deps/disarm" -I"$BUILD_DIR/gen/disarm" -c "$TPDE_DIR/deps/disarm/encode.c" -o "$BUILD_DIR/obj/disarm_encode.o"
fi

# 6. Build tpde-encodegen & generate encode_template_{x64,arm64}.hpp
if [ ! -x "$BUILD_DIR/tpde-encodegen" ]; then
  echo "[tpde-jit] Building tpde-encodegen..."
  "$CXX_BIN" -std=c++20 -O2 -fno-exceptions -fno-rtti \
    -DTPDE_ARCH_X86_64 -DTPDE_ARCH_AARCH64 \
    -I"$TPDE_DIR/tpde-encodegen/src" -I"$TPDE_DIR/tpde/include" -I"$LLVM_INC" \
    $LLVM_CXXFLAGS \
    "$TPDE_DIR/tpde-encodegen/src/main.cpp" \
    "$TPDE_DIR/tpde-encodegen/src/encode_gen.cpp" \
    "$TPDE_DIR/tpde-encodegen/src/x64/Target.cpp" \
    "$TPDE_DIR/tpde-encodegen/src/arm64/Target.cpp" \
    "$TPDE_DIR/tpde/src/base.cpp" \
    "$TPDE_DIR/tpde/src/util/SmallVector.cpp" \
    $LLVM_LDFLAGS $LLVM_LIBS \
    -o "$BUILD_DIR/tpde-encodegen"
fi

if [ ! -f "$BUILD_DIR/gen/encode_template_x64.hpp" ]; then
  echo "[tpde-jit] Generating encode_template_x64.hpp..."
  "$CC_BIN" -c -emit-llvm -ffreestanding -fcf-protection=none -O3 -fomit-frame-pointer -fno-math-errno \
    --target=x86_64-linux -march=x86-64-v4 \
    -o "$BUILD_DIR/gen/encode_template_x64.bc" "$TPDE_DIR/tpde-llvm/src/encode_template.c"
  "$BUILD_DIR/tpde-encodegen" -o "$BUILD_DIR/gen/encode_template_x64.hpp" \
    "$BUILD_DIR/gen/encode_template_x64.bc" "$TPDE_DIR/tpde-llvm/src/encode_template.ll"
fi

if [ ! -f "$BUILD_DIR/gen/encode_template_arm64.hpp" ]; then
  echo "[tpde-jit] Generating encode_template_arm64.hpp..."
  "$CC_BIN" -c -emit-llvm -ffreestanding -fcf-protection=none -O3 -fomit-frame-pointer -fno-math-errno \
    --target=aarch64-linux -march=armv8.1-a \
    -o "$BUILD_DIR/gen/encode_template_arm64.bc" "$TPDE_DIR/tpde-llvm/src/encode_template.c"
  "$BUILD_DIR/tpde-encodegen" -o "$BUILD_DIR/gen/encode_template_arm64.hpp" \
    "$BUILD_DIR/gen/encode_template_arm64.bc" "$TPDE_DIR/tpde-llvm/src/encode_template.ll"
fi

# 7. Compile tpde + tpde-llvm core object files
TPDE_SRCS=(
  "$TPDE_DIR/tpde/src/Assembler.cpp"
  "$TPDE_DIR/tpde/src/AssemblerElf.cpp"
  "$TPDE_DIR/tpde/src/ElfMapper.cpp"
  "$TPDE_DIR/tpde/src/FunctionWriter.cpp"
  "$TPDE_DIR/tpde/src/StringTable.cpp"
  "$TPDE_DIR/tpde/src/ValueAssignment.cpp"
  "$TPDE_DIR/tpde/src/base.cpp"
  "$TPDE_DIR/tpde/src/util/SmallVector.cpp"
  "$TPDE_DIR/tpde/src/x64/FunctionWriterX64.cpp"
  "$TPDE_DIR/tpde/src/arm64/FunctionWriterA64.cpp"
  "$TPDE_DIR/tpde-llvm/src/JITMapper.cpp"
  "$TPDE_DIR/tpde-llvm/src/LLVMAdaptor.cpp"
  "$TPDE_DIR/tpde-llvm/src/LLVMCompiler.cpp"
  "$TPDE_DIR/tpde-llvm/src/x64/LLVMCompilerX64.cpp"
  "$TPDE_DIR/tpde-llvm/src/arm64/LLVMCompilerArm64.cpp"
)

OBJS=("$BUILD_DIR/obj/fadec_encode2.o" "$BUILD_DIR/obj/disarm_encode.o")
for src in "${TPDE_SRCS[@]}"; do
  base="$(basename "$src" .cpp)"
  obj="$BUILD_DIR/obj/${base}.o"
  OBJS+=("$obj")
  if [ ! -f "$obj" ] || [ "$src" -nt "$obj" ]; then
    echo "[tpde-jit] Compiling ${base}.cpp..."
    "$CXX_BIN" $CXXFLAGS $COMMON_INC -I"$LLVM_INC" $LLVM_CXXFLAGS -c "$src" -o "$obj" &
  fi
done
wait

# 8. Compile & link exocomp-tpde-jit
echo "[tpde-jit] Linking exocomp-tpde-jit..."
"$CXX_BIN" $CXXFLAGS $COMMON_INC -I"$LLVM_INC" $LLVM_CXXFLAGS \
  "$JIT_DIR/exocomp_tpde_jit.cpp" "${OBJS[@]}" \
  $LLVM_LDFLAGS $LLVM_LIBS -lm \
  -o "$BUILD_DIR/exocomp-tpde-jit"

echo "[tpde-jit] Built: $BUILD_DIR/exocomp-tpde-jit ($(wc -c < "$BUILD_DIR/exocomp-tpde-jit") bytes)"
