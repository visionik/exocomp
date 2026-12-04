# Exocomp Native JIT & Standalone Runtime (`native/tpde-jit`)

Exocomp's 4-engine execution spectrum shares one Verin frontend (`caps: none`):
- **`dyn`** — Full dynamic JS/TS Bytecode VM (`Proxy`, NFA `RegExp`, `async`/`await`, durable `.exoc` snapshots)
- **`wasm`** — Zero-import portable WebAssembly 128-bit SIMD sandbox (strongest linear-memory isolation)
- **`jit`** — **Zero-LLVM Direct TPDE Core JIT** (`EXO1` binary IR → Braun SSA → x86-64 / ARM64 machine code in ~`0.05–0.17 ms`, with baked-in fuel, stack-depth, and bounds guards)
- **`aot`** — Full optimizing LLVM `-O3` AOT (`--target aot --run/--bench`, content-addressed cache in `.exocomp-cache/`)

Core Exocomp (`libexocomp.a`, `exocomp.wasm`) stays 100% `caps: none` (`ambientSyscalls = 0`).

## Binaries Built Here

| Binary | Build Script | Deps | Size | Role |
| --- | --- | --- | ---: | --- |
| `exocomp-jit-core` | `npm run build:jit` (`build-core.sh`) | **Zero LLVM**, libc/libm only | ~`221 KB` (macOS ARM64) / ~`2.2 MB` (Linux x64) | Standalone Zero-LLVM `EXO1` → native JIT |
| `exocomp-native` | `npm run build:native` (`build-native.sh`) | **Zero Node, Zero LLVM**, fuses `libexocomp.a` + TPDE Core | ~`5.5 MB` | Single native CLI/daemon (`auto\|dyn\|jit`, **~6 ms OS cold start**, **<1 ms in-process cold 1-shot**) |
| `exocomp-tpde-jit` | `npm run build:tpde` (`build.sh`) | LLVM 22 (`libLLVM`) | ~`6.8 MB` | Optional LLVM IR (`.ll`) → TPDE-LLVM runner (`--target tpde`) |

## Baked-In Safety (`exocomp-jit-core` & `exocomp-native`)
- **Zero `libLLVM` C++ parser attack surface** (~5K-LOC TPDE core only).
- **Zero `dlsym` exposure:** integer-indexed 21-entry math/memory helper table (`exo_h_*`).
- **Deterministic fuel checks** on every call prologue and loop backedge (`OutOfFuel` trap).
- **Hard recursion depth guard** on every call prologue (`RangeError` trap, `--max-depth`).
- **Explicit unsigned bounds checks** on every TypedArray load/store inside a bounded `--max-mem` scratch arena (zero raw host pointers in `EXO1` IR).
- **Native Apple Silicon macOS (`arm64-apple-darwin`)** via `tpde-darwin-arm64.patch`: reserves `x18`, uses `MAP_JIT` + `pthread_jit_write_protect_np` + `sys_icache_invalidate` + 16-byte AArch64 PLT veneers (no Mach-O linker required).

## Usage

```bash
# Build zero-LLVM JIT core (~2s, no LLVM needed!)
npm run build:jit

# Build single fused native binary (libexocomp.a + zero-LLVM TPDE Core)
npm run build:native

# Run directly with ~6ms OS cold start (auto routes static TS -> jit, dynamic JS -> dyn)
./native/tpde-jit/build/exocomp-native run -e 'function fib(n: number): number { return n <= 1 ? n : fib(n-1) + fib(n-2); } return fib(26);'

# Compare via CLI across all backends
node bin/exocomp.ts aot -e 'function fib(n: number): number { return n <= 1 ? n : fib(n-1) + fib(n-2); } return fib(26);' --target jit --bench
node bin/exocomp.ts aot -e 'function fib(n: number): number { return n <= 1 ? n : fib(n-1) + fib(n-2); } return fib(26);' --target aot --bench
```
