# Exocomp

> A safer, native-TypeScript JavaScript runtime built for AI Agent **Code Mode**, written in [Verin](https://github.com/visionik/verin), with a **100% Pure-Verin native JIT** (`x86-64` SSE2/AVX/AVX2+FMA & `ARM64` NEON) plus WebAssembly 1.0 + LLVM IR AOT compilers.

Named after the small autonomous repair drones in *Star Trek: The Next Generation* that synthesize the exact custom tool they need inside sealed conduits, **Exocomp** lets AI agents synthesize and run TypeScript programs safely inside a hardened, sub-millisecond, zero-`eval()`, zero-capability (`caps: none`) sandbox.

## Highlights

- **Safer QuickJS + Native TypeScript:** Runs strict ES2023+ and TypeScript directly with zero `tsc` or `esbuild` step, compile-time rejection of `eval()` / `new Function()` / `with` / `__proto__` mutation / dynamic `import()`, frozen shared ROM intrinsics (`bit 31 == 1`), mandatory static pre-execution Bytecode Verifier, and Thompson-NFA linear-time ReDoS-proof `RegExp`.
- **Built in Verin (Triple-Target Output):** Written in strict TP7 `unit` modules with `u32` arena slab handles (zero raw C pointers), compiling from one codebase under `--allow-cap ""` to **LLVM Native** (`dist/libexocomp.a` + `dist/exocomp.h`), **Fast i64 WASM** (`dist/exocomp.wasm`, ~1.7 MB), and **Safe WASM** — verified 100% 4-way bit-identical against Node.js (V8) across 61 test suites (**100-program standalone `.ts` corpus**, 108-program diff suite, 210-program differential AST fuzzer) + ASAN/UBSAN.
- **Built for AI Agent Code Mode (True Zero-Replay Mid-Loop & Mid-`await` Sessions, Durable Tools & `EXOC v2` Forking):** First-class `async`/`await` flat heap state machines, `function*` / `async function*` generators with lazy `.drop()`/`.take()`/`.toArray()`, `for await..of`, `Promise.all`/`race`/`allSettled` parallel host tool batching (SPEC 5.3.2), static `import`/`require()` mapped to host tool namespaces (dynamic `import()` strictly forbidden), persistent zero-replay REPL sessions (`createExocompSession`, `sessionEval`, `sessionCall`, cooperative `sliceFuel`/`sliceMs`/`suspend()`, zero-replay `resume()`, mid-loop & mid-`await` speculative `fork()`, time-travel `rollback()`), SHA-256 tamper-evident **`EXOC v2`** delta-from-ROM binary snapshots with verified **`SEC2_CALLSTACK`** live call-frame serialization (`0.56–0.64 ms` dump/restore, cross-engine WASM ↔ Native portable, verified against 500+ adversarial fuzz cases under ASAN/UBSAN), ergonomic **`Host.*` ABI** (`Host.fn`, `Host.durableFn({ start, wait, cancel })`, `Host.namespace` with Levenshtein suggestions, `Host.observe` silent-on-suspend, `Host.fail`), pure-data Web helpers (`URL`, `URLSearchParams`, `Headers`, `TextEncoder`/`TextDecoder`, `atob`/`btoa`, `structuredClone`, `Uint8Array` base64/hex, tagged templates + `String.raw`), interactive `.fork`/`.save`/`.load` REPL, 16-tool `--mcp` server, `--stdio` NDJSON + `SESS_*` live session daemon, and OpenAPI 3.1 `exocomp serve`.
- **Head-to-Head vs Psychoscript & V8 ([docs/PSYCHOSCRIPT_BENCH.md](docs/PSYCHOSCRIPT_BENCH.md)):** 16/16 benchmark parity (`ALL OK` across native & WASM), **3.31× smaller** standalone native binary (`3.26 MiB` vs Psychoscript Rust `10.80 MiB`, `38.7 KiB` JIT trampoline, `2.79 MiB` `exocomp.wasm`, `3.25 MiB` in-process C11 N-API `exocomp.node`, `0` ambient syscalls), **12.9× faster** on `fib(22)` (`0.124 ms` JIT vs `1.60 ms` PsyRs / `0.565 ms` V8), **3.05× faster than V8 & 2.39× faster than PsyRs** on `array-callbacks-50k` (`4.73 ms` via Verin `i32x4`/`u32x4` SIMD HOF fast paths vs `14.43 ms` V8 / `11.30 ms` PsyRs / `43.80 ms` PsyTS!), **7.8× faster** on `Float32Array` fill (`3.69 ms` WASM SIMD vs `28.80 ms` PsyRs / `3.94 ms` V8), **7.8× faster** on vertex transform (`1.36 ms` JIT vs `10.60 ms` PsyRs / `2.33 ms` V8), **4.9× faster** on 4×4 matmul (`4.82 ms` WASM AOT vs `23.60 ms` PsyRs), **`12.9 µs` in-process** on `plugin-reducer-small` (`58 µs` via N-API vs `23 µs` PsyRs / `77 µs` PsyTS), **`0.69 ms`** on `plugin-reducer-100k` (**1.26× faster than PsyRs `0.87 ms` & 5.4× faster than PsyTS**), **`9.76 ms`** on `generator-iteration` (pinned 1-frame generators + unboxed `i64` VM loop), and **`24.2 ms`** on `destructuring-spread-50k`.
- **Pure-Verin Native JIT + Fast AOT Today:** Unified 3-address Register IR + preserved TypeScript Type Sidecar powers the Tier 0 Register Bytecode VM (4-way PIC, verified superinstructions), the **100% Pure-Verin Native JIT** (`src/aot/exo_ir` $\rightarrow$ `exo_ssa` $\rightarrow$ `exo_regalloc` $\rightarrow$ `exo_emit_x64`/`exo_emit_a64` $\rightarrow$ `EXOJ` binary container + `35–39 KB` plain-C11 W^X trampoline; zero C++, zero TPDE, zero LLVM, zero-copy `VerinBytesView` handoff, `--strict-math` IEEE-754 toggle), and the Phase 5 Tier 1 AOT compiler (`wasm` 1.0 + 128-bit `v128` SIMD & `llvm` IR) — supporting zero-annotation closed-script JS inference, call-site TypedArray param inference, top-level arrow/funcExpr helpers, local `new TypedArray(N)` & dynamic numeric JS arrays (`[...]` / `new Array(N).fill(expr)`), compound bitwise/modulo assignments (`%=`, `&=`, `|=`, `^=`, `<<=`, `>>=`, `>>>=`), static ASCII string `s.length`/`s.charCodeAt(i)` fast-paths, `for..of` SIMD loops, static `.reduce()` / `.indexOf()` / `.includes()` / `.some()` / `.every()` 32B/iter SIMD, numeric object literal SROA + destructuring, exact `Math.round`/`hypot` & `Number.is*`/`Number.*` constants, LLVM transcendental `Math.*` intrinsics, `switch` `br_table`, and 141+ WASM 128-bit SIMD kernels with sound Tier 0 fallback.

## 4-Engine Execution Spectrum (`dyn | wasm | jit | aot`)

All four engines share one Verin frontend (unified JS/TS Pratt parser, compile-time security gate, static `tools.*` manifest, and Type Sidecar):

| Engine | Backend | Cold Start / Compile | Steady-State Speed | Safety Model |
| --- | --- | --- | --- | --- |
| **`dyn`** | Verin Bytecode VM (`src/vm.verin`) | `<1 ms` | Full JS/TS, `Proxy`, NFA `RegExp`, `async`/`await`, durable `.exoc` snapshots | `caps: none`, deterministic fuel, `maxMem`, verified bytecode |
| **`wasm`** | Zero-Import WASM 128-bit SIMD (`src/aot/wasm_aot.verin`) | `~1–4 ms` in-proc | **5×–315× vs V8** on 141+ `v128` SIMD kernels | **Strongest isolation:** separate WASM linear memory + guard pages |
| **`jit`** | **100% Pure-Verin Native JIT** (`src/aot/exo_ssa` + `exo_emit_x64`/`a64` + `native/jit/`) | **`~0.3–1.4 ms` Verin compile**, **`~2–6 ms` OS cold** | **2.74× geomean vs Bun**, **3.06× vs Node**, **47.2× vs QuickJS** (ARM64); **1.84× vs TPDE**, **5.47× vs V8** (x86-64) | **Tiny C11 TCB (`35 KB` macOS / `39 KB` Linux trampoline):** **96.9% Verin**, zero C++, zero `libLLVM`, zero `dlsym`, `caps: none`, baked-in fuel, stack-depth & bounds checks, FNV-1a integrity, `--strict-math` |
| **`aot`** | Full Optimizing LLVM `-O3` (`src/aot/llvm_aot.verin` → cached `clang -O3`) | `~200 ms` once (cached) | **Peak wall clock** (full AVX2/NEON auto-vec, inlining, unrolling) | Content-addressed `.exocomp-cache/` native artifacts |

### Standalone Pure-Verin + C11 Native Binary (`exocomp-native`, Zero Node.js, Zero C++, Zero LLVM)

Fuse `dist/libexocomp.a` (`caps: none`, `ambientSyscalls: 0`) + our 1,094-LOC plain-C11 W^X trampoline (`native/jit/exocomp_jit.c` + `exocomp_native.c`) with zero-copy `VerinBytesView` `EXOJ` handoff into one ~4.2 MB standalone native binary for Linux x86-64 or Apple Silicon macOS (`MAP_JIT` + `x18`):

```bash
npm run build:dist                           # dist/exocomp.wasm + dist/libexocomp.a (caps: none, ambientSyscalls: 0)
bash native/jit/build-jit.sh --with-native   # Pure-C11 exocomp-jit (39 KB) + standalone exocomp-native (~4.2 MB)

# Automatic pure-Verin JIT -> dyn VM fallback with zero-copy EXOJ handoff:
./native/jit/exocomp-native eval -e 'function fib(n: number): number { return n <= 1 ? n : fib(n-1)+fib(n-2); } return fib(26);'
./native/jit/exocomp-native eval script.ts --mode jit --strict-math   # Strict per-op IEEE-754 (disables FMA contraction)
./native/jit/exocomp-native check -e 'const r = await tools.fetch("https://x"); return r;'

# Differential & performance oracle against the retained C++20 TPDE Core (`native/tpde-jit/`):
npm run oracle:jit
```

### Verified End-to-End Cold-Start Benchmarks (vs Node.js V8 & Bun JSC)

**Linux x86-64 — Full OS Cold Start & In-Process Cold 1-Shot (`exocomp-native` vs Node v22.23.5):**
| Workload | `exocomp-native` OS cold | Node `.ts` OS cold | **OS Speedup** | `exocomp-native` 1-shot *(TS→ans)* | V8 cold 1-shot | **1-Shot Speedup** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `fib26` | **`8.47 ms`** | `115.50 ms` | **13.6×** | **`2.83 ms`** | `4.67 ms` | **1.65×** |
| `softmax4096` | **`6.02 ms`** | `115.75 ms` | **19.2×** | **`0.92 ms`** | `2.50 ms` | **2.70×** |
| `reduceU8_16K` | **`6.10 ms`** | `118.94 ms` | **19.5×** | **`0.89 ms`** | `3.55 ms` | **4.00×** |
| `mathHypot4096` | **`5.80 ms`** | `113.61 ms` | **19.6×** | **`0.64 ms`** | `2.30 ms` | **3.57×** |
| `sroaPhysics100K` | **`6.19 ms`** | `117.34 ms` | **19.0×** | **`1.05 ms`** | `3.45 ms` | **3.28×** |

**Native Apple Silicon macOS (`arm64-apple-darwin`, `237 KB` zero-LLVM `exocomp-jit-core`, `MAP_JIT` + `x18` + NEON SIMD vs Bun `1.3.11` & Node `v26.4.0`):**
- **OS Cold Start (`fork+exec`):** **`2.26–3.01 ms`** vs Bun `8.05–9.41 ms` (**`3.1×–3.8×` faster than Bun**) vs Node `44.59–45.97 ms` (**`15.3×–20.1×` faster than Node**).
- **JIT Compile Time (`EXO1` → native ARM64):** **`0.020–0.053 ms`** (`20–53 µs`).
- **NEON SIMD & Inline Math vs Bun `1.3.11`:** `xorSumU8_16K_SIMD` **`6.06×` faster cold / `1.54×` faster warm**, `dotF64_4096_SIMD` **`3.84×` faster cold**, `reduceU8_16K` **`3.76×` faster cold**, `mathHypot4096` **`2.11×` faster cold** — all with live fuel, recursion-depth, and bounds checks!

## Architecture at a Glance

```mermaid
flowchart TD
    SRC["JS / TS Source (Strict Mode, No eval)"] --> PARSE["Unified JS/TS Pratt Parser + Static Scope Resolver"]
    PARSE --> DESUGAR["TS Lowering (enums, classes, async -> state machines)"]
    PARSE --> TYPES["TS Type Sidecar (Preserved Annotations)"]
    DESUGAR --> IR["3-Address Register IR + Static Tool Manifest"]
    IR --> VERIFY["Static Bytecode Verifier (opcodes, regs, jumps, caps)"]
    VERIFY --> VM["Tier 0: Register Bytecode VM (br_table, 4-way PIC, u32 Arena, Fuel, Proxy)"]
    IR --> AOT["Tier 1 (Phase 5): TS-Guided AOT Backend (WASM 1.0 / LLVM IR)"]
    TYPES --> AOT
    VM --> HOST["Code Mode Host Bridge (--stdio, --mcp, EXOC Snapshots)"]
    AOT --> HOST
```

## CLI Quickstart

```bash
# Evaluate strict TypeScript directly (zero build step, caps: none; add --aot for Tier 1 hybrid)
node --experimental-strip-types bin/exocomp.ts eval 'const xs: number[] = [1,2,3,4]; return xs.map(x => x * x).reduce((a,b) => a + b, 0);'
node --experimental-strip-types bin/exocomp.ts eval 'function fib(n: number): number { return n <= 1 ? n : fib(n-1)+fib(n-2); } return fib(20);' --aot

# Run a .ts file (add --aot for automatic Tier 1 WASM AOT + Tier 0 fallback) or verify static security + SPEC 5.2 tool manifest
node --experimental-strip-types bin/exocomp.ts run script.ts --json --aot
node --experimental-strip-types bin/exocomp.ts check agent.ts --json

# Generate TypeScript ambient `declare const tools` types from an agent script
node --experimental-strip-types bin/exocomp.ts dts agent.ts --out tools.d.ts

# Inspect verified bytecode, Type Sidecar, Tier 1 AOT/SIMD advisor, unified profiler, or execution trace
node --experimental-strip-types bin/exocomp.ts inspect script.ts
node --experimental-strip-types bin/exocomp.ts explain script.ts
node --experimental-strip-types bin/exocomp.ts profile script.ts --compare-v8
node --experimental-strip-types bin/exocomp.ts trace script.ts
node --experimental-strip-types bin/exocomp.ts completion bash   # or zsh | fish

# Phase 5 TypeScript-guided AOT compile to standalone .wasm or verified LLVM .ll (add --bench for Tier0/Tier1/V8 report)
node --experimental-strip-types bin/exocomp.ts aot kernel.ts --target wasm --out kernel.wasm --bench
node --experimental-strip-types bin/exocomp.ts aot kernel.ts --target llvm --out kernel.ll

# Differential parity vs V8, microbenchmark (+ V8/AOT comparison), project scaffold, live watch, REPL, test runner, and doctor
node --experimental-strip-types bin/exocomp.ts init my-agent
node --experimental-strip-types bin/exocomp.ts diff script.ts
node --experimental-strip-types bin/exocomp.ts bench script.ts --iters 50 --compare-v8
node --experimental-strip-types bin/exocomp.ts watch script.ts --aot
node --experimental-strip-types bin/exocomp.ts repl
node --experimental-strip-types bin/exocomp.ts test test/corpus --diff
node --experimental-strip-types bin/exocomp.ts doctor

# Durable SPEC 12 EXOC binary suspend/resume checkpoints (SHA-256 tamper-protected)
node --experimental-strip-types bin/exocomp.ts snapshot agent.ts --out turn1.exoc --json
node --experimental-strip-types bin/exocomp.ts resume turn1.exoc --results '[{"id":0,"ok":true,"value":42}]' --json

# Persistent AI Agent Code Mode servers (CORE-style NDJSON, MCP JSON-RPC 2.0, or local HTTP JSON)
node --experimental-strip-types bin/exocomp.ts --stdio
node --experimental-strip-types bin/exocomp.ts --mcp
node --experimental-strip-types bin/exocomp.ts serve --port 8787
```

## Measured Performance (`@deft/accretive` Paired Telemetry, `n=15`)

Every performance optimization is gated by fixed-`n=15` paired testing (`experiments/bench.ts`) and logged in [LEDGER.md](LEDGER.md):

| Stage | Tier 0 Bench Suite (Fast WASM + LLVM Native) | Speedup vs Baseline | 4-Way Parity |
| --- | ---: | ---: | ---: |
| Phase 1 Initial Baseline | `183.20 ms` (`128.86` + `54.34 ms`) | `1.00x` | `100%` |
| Cycle 1–4 (Outline, Smi ops, 4-way PIC, Superinsts `0x3A..0x42`) | `59.40 ms` | `3.08x` | `100%` |
| Cycle 6–9 (Pratt Parser, Deep VM Outline, IR Opts & Hashed IC) | `54.07 ms` (`36.77` + `17.30 ms`) | `3.39x` | `100%` |
| Cycle 10–12 (Lazy Clos, Hashed Map/Set, Regex Prefilter) | **`51.33 ms`** (`34.73` + `16.60 ms` `-O1`) | **`3.57x`** | **`100%`** |
| Cycle 14 Production Native (`--profile fast`, LLVM `-O2`) | `14.85 ms` Native (`1.19x` faster than Node v22 cold TS) | `3.66x` Native | `100%` |
| Cycle 17 Release Native (`--profile release`, LLVM `-O3`) | **`13.01 ms`** Native (**`1.36x` faster than Node v22 cold TS `17.70 ms`**) | **`4.18x` Native** | **`100%`** |

**Phase 5 Tier 1 AOT Speedups (over Tier 0 VM & vs Node.js v22 V8 TurboFan JIT, 100% parity):**
- Hybrid `evalHybrid()` / `--aot` (`fib(20)`): cold `48.64 ms -> 0.86 ms` (**`56.4x`**), cached **`0.106 ms`** (**`~460x`** over Tier 0 VM)
- `arithLoop(4000) + fib(20)`: `60.4 ms -> 0.109 ms` (**`552x–850x`**, 507B `.wasm`)
- Recursive `fib(26)` vs Node v22 V8 TurboFan JIT (`2.59 ms`): WASM AOT **`1.22 ms` (`2.1x` faster than V8)**, LLVM `-O3` **`0.78 ms` (`3.3x` faster than V8)**
- Cross-function prime sieve (`isPrime` + `Math.sqrt` + `break`/`continue`): `3.88 ms -> 0.00388 ms` (**`999x–1,785x`**, 726B `.wasm`)
- **WASM 128-bit SIMD (`v128 f64x2`) `Float64Array`/`Float32Array`/`Int32Array` vector kernels:**
  - `dotF64(256)`: `10.8–15.1 ms -> 0.00053–0.00071 ms` (**`15,298x–23,943x` over Tier 0 VM**, 667–876B `.wasm`)
  - Reductions (`n=4096`): `dotF64` **`1.92 µs` (`5.4x–8.3x` vs V8)**, `sumF64` **`1.64 µs` (`4.0x` vs V8)**, `dotF32` **`1.93 µs` (`4.6x` vs V8)**, `maxBranchF64` **`1.89 µs` (`3.2x` vs V8)**, AI embedding `l2DistF32(1536)` **`0.94 µs` (`8.26x` vs V8)**
  - Elementwise & 3-array transforms (`n=4096`): `saxpyF64` **`2.02 µs` (`3.8x` vs V8)**, `saxpyF32` **`2.60 µs` (`4.3x` vs V8)**, `vecAddF64` **`2.05 µs` (`3.5x` vs V8)**, `vecSubF64` **`2.03 µs` (`3.5x` vs V8)**, `vecScaleF32` **`1.68 µs` (`4.4x` vs V8)**, `fillF64` **`1.16 µs` (`3.4x` vs V8)**, `copyF64` **`1.48 µs` (`5.7x` vs V8)**, `copyF32` **`0.68 µs` (`12.3x` vs V8, 24.3 GB/s)**, `floor/ceil/truncF64` **`1.39–1.53 µs` (`3.7x` vs V8, 23.6 GB/s)**, `absF64`/`negF64` **`1.57 µs` (`3.1x` vs V8, 20.9 GB/s)**, `add3F64`/`mul3F64`/`sub3F32` (**`3.4x–7.2x` vs V8**)
  - **8-element/iter (32B/iter) `i32x4`/`i64x2`/`f32x4` SIMD (`n=4096`):** `minI32` **`0.41 µs` (`20.5x` vs V8, 40.1 GB/s)**, `addBiasI32` **`0.65 µs` (`16.7x` vs V8, 25.2 GB/s)**, `and/or/xorMaskI32` **`0.62–0.65 µs` (`14.5x–15.8x` vs V8, 26.7 GB/s)**, `maxI32` **`0.45 µs` (`12.0x` vs V8, 36.4 GB/s)**, `ceil/floor/truncF32` **`0.71–0.74 µs` (`9.8x–10.8x` vs V8, 23.1 GB/s)**, `mulF32`/`absI32`/`sqrtOutF32` **`0.58–1.25 µs` (`9.9x` vs V8, 28.1 GB/s)**, `addI32` **`0.69 µs` (`9.6x` vs V8)**, `neg/absF32` **`0.76 µs` (`8.5x–9.1x` vs V8, 21.5 GB/s)**, `reluF32` **`0.63 µs` (`7.6x` vs V8, 26.0 GB/s)**, `scaleF32` **`0.81 µs` (`5.5x` vs V8, 20.1 GB/s)**, `maxF32` **`0.82 µs` (`6.0x` vs V8, 19.9 GB/s)**, `sumI32` **`1.17 µs` (`5.3x` vs V8)**
  - **32-byte/iter `Uint8Array` SIMD (`16 KB` buffers, 612–3,329B `.wasm`):** `minU8Math` **`0.46 µs` (`71.4x` vs V8, 36.0 GB/s)**, `isAscii` **`0.45 µs` (`69.9x` vs V8, 36.5 GB/s)**, `xorMaskU8` **`0.70 µs` (`54.8x` vs V8, 23.5 GB/s)**, `orMaskU8` **`0.64 µs` (`47.8x` vs V8, 25.8 GB/s)**, `maxU8` **`0.43 µs` (`47.1x` vs V8, 38.5 GB/s)**, `countRangeU8` **`1.01 µs` (`46.3x` vs V8)**, `toLowerAscii` **`1.19 µs` (`44.8x` vs V8)**, `fillU8` **`0.48 µs` (`43.5x` vs V8, 34.2 GB/s)**, `replaceByte` **`0.84 µs` (`38.7x` vs V8)**, `xorBufU8` **`0.77 µs` (`36.1x` vs V8)**, `notU8` **`0.88 µs` (`35.8x` vs V8)**, `indexOfByte` (`memchr`) **`0.88 µs` (`35.3x` vs V8)**, `bytesEqual` (`memcmp`) **`1.12 µs` (`34.3x` vs V8)**, `countByte` **`1.14 µs` (`31.5x` vs V8)**, `copyU8` **`0.76 µs` (`28.3x` vs V8)**, `sumU8` **`1.18 µs` (`16.9x` vs V8)**
- **Zero-Annotation Plain-JS AOT (Functional HOFs, `for..of`, Arrows, TypedArrays, Dense JS Arrays & Object SROA):** Idiomatic `Uint8Array.reduce(max)` **`1.09 µs` (`314.93x` vs V8 JIT, 703B `.wasm`)**, `Uint8Array.reduce(sum)` **`1.63 µs` (`185.88x` vs V8 JIT)**, `Uint8Array.every(x => x < 128)` **`1.90 µs` (`142.83x` vs V8 JIT)**, `for..of` sum on 16KB U8 **`1.62 µs` (`76.73x` vs V8 JIT)**, `Float32Array.some(x => x > 50)` **`1.58 µs` (`50.41x` vs V8 JIT)**, `Uint8Array.indexOf(90)` **`1.60 µs` (`34.83x` vs V8 JIT)**, `Math.hypot` 4096-iter loop **`28.52 µs` (`6.72x` vs V8 JIT, 263B `.wasm`)**; plain JS `for..of` on `new Array(4096)` **`2.69 µs` (`9.93x` vs V8 JIT)**, arrow `dot` **`4.09 µs` (`7.88x` vs V8 JIT)**, `Array.reduce(sumSq)` **`2.72 µs` (`6.98x` vs V8 JIT)**, `Array.every` **`3.40 µs` (`4.70x` vs V8 JIT)**; plain JS `fib(26)` **`1.18 ms` (`2.14x` vs V8 JIT, 138B `.wasm`)**; local numeric object SROA `sroaStats4096` **`27.45 µs` (`1.37x` vs V8 JIT, `8,670x` vs Tier 0 VM)** & `sroaPhysics100K` **`187.47 µs` (`1.21x` vs V8 JIT, 244B `.wasm`, zero linear memory)**
- **32B/Iter Image/Pixel `Uint8Array` SIMD (`16 KB` buffers, 3,136B `.wasm`):** `darkenU8` **`0.56 µs` (`47.87x` vs V8, 29.1 GB/s)**, `addSat3U8` **`1.07 µs` (`47.01x` vs V8)**, `subSat3U8` **`1.09 µs` (`46.40x` vs V8)**, `brightenU8` **`0.56 µs` (`43.67x` vs V8, 29.3 GB/s)**, `subWrapU8` **`32.63x`**, `addWrapU8` **`31.77x`**, `absDiffU8` **`27.88x`**, `blendAvgU8` (`i8x16.avgr_u`) **`25.71x`** vs V8 JIT
- **LLVM IR Transcendental `Math.*` (`exp`/`log`/`sin`/`cos`/`tan`/`tanh`/`atan2`/`pow`, `N=4096`):** `softmaxEntropy(512)` **`60,525x` vs Tier 0 VM**, `sigmoidVec` **`2.20x` vs V8 JIT**, `softmaxEntropy` **`1.88x` vs V8 JIT**, `geluVec` **`1.18x` vs V8 JIT**
- **32B/Iter Shifts, Threshold Counts, Clamps, Elementwise Min/Max & Early-Exit Float Search (`n=4096`):** `min3U8` **`41.27x`**, `maxBufU8` **`30.59x`**, `clampI32` **`17.94x`**, `maxBufI32` **`14.22x`**, `replaceI32` **`10.46x`**, `eqF32` **`10.00x`**, `countRangeI32` **`9.30x`**, `arraysEqualI32` **`9.28x`**, `countEqI32` **`7.52x`**, `min3F32` **`7.40x`**, `countLeF32` **`6.13x`**, `indexOfF32` **`4.69x`** vs V8 JIT
- `Float32Array` ReLU+dot & `Uint8Array` XOR checksum (`reluDotF32(256)`): `6.86 ms -> 0.00353 ms` (**`1,942x`**, 435B `.wasm`)

### Pure-Verin Native JIT (`jit`) vs Bun, Node, Deno, QuickJS-ng & TPDE Core

Zero C++, zero `libLLVM`, zero `dlsym` (`35 KB` ARM64 macOS / `39 KB` x86-64 Linux plain-C11 W^X trampoline; **96.9% Verin** core), with baked-in deterministic fuel metering, recursion depth caps, frameless leaf shrink-wrapping, scalar FMA + guarded coupled-FMA recurrence substitution (`--strict-math` disables FMA contraction), inline NEON / AVX2+FMA SIMD, and FNV-1a integrity verification:

**Apple Silicon ARM64 (`arm64-apple-darwin`, head-to-head on same machine, 8/8 wins):**
| Workload (ARM64, Warm) | Exocomp Pure-Verin JIT | Bun `1.3.11` | vs Bun | Node `v26.4.0` | vs Node | QuickJS-ng `0.18.0` | vs QuickJS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `sumF64_4096_SIMD` (4-accum 64B/iter NEON) | **`1.30 µs`** | `5.80 µs` | **`4.46×`** | `6.10 µs` | **`4.69×`** | `160.2 µs` | **`123.2×`** |
| `dotF64_4096_SIMD` (4-accum 64B/iter NEON) | **`1.61 µs`** | `9.20 µs` | **`5.71×`** | `8.50 µs` | **`5.28×`** | `241.5 µs` | **`150.0×`** |
| `reduceU8_16K` (pure-NEON `uaddlp`/`uadalp`) | **`4.25 µs`** | `14.10 µs` | **`3.32×`** | `10.80 µs` | **`2.54×`** | `591.3 µs` | **`139.1×`** |
| `xorSumU8_16K_SIMD` (post-indexed `ldp`/`stp q`) | **`4.50 µs`** | `13.60 µs` | **`3.02×`** | `14.90 µs` | **`3.31×`** | `754.0 µs` | **`167.6×`** |
| `mathHypot4096` (inline `FREM` + `csel` `hypot`) | **`6.26 µs`** | `21.20 µs` | **`3.39×`** | `30.40 µs` | **`4.86×`** | `172.5 µs` | **`27.6×`** |
| `softmax4096` (NEON `<1 ULP` `exp` + `log`) | **`11.68 µs`** | `22.90 µs` | **`1.96×`** | `25.80 µs` | **`2.21×`** | `254.0 µs` | **`21.7×`** |
| `sroaPhysics100K` (coupled-FMA; `--strict-math`: `174.5 µs`) | **`105.35 µs`** | `174.0 µs` | **`1.65×`** | `174.9 µs` | **`1.66×`** | `4,290.0 µs` | **`40.7×`** |
| `fib26` (frameless leaf shrink-wrap + `cbnz`) | **`332.3 µs`** | `449.5 µs` | **`1.35×`** | `1,004.0 µs` | **`3.02×`** | `2,998.0 µs` | **`9.0×`** |
| **8-Test Geometric Mean** *(9-test incl. `tailEdge_37`: `3.02×` Bun / `3.71×` Node / `3.81×` Deno)* | — | — | **`2.74×`** | — | **`3.06×`** | — | **`47.2×`** |

**Linux x86-64 (`npm run oracle:jit`, Pure-Verin AVX2+FMA vs retained C++20 TPDE Core & Node `v22.23.5` V8, 8/8 wins + 6/6 safety/trap parity):**
- **Geometric Mean:** **`1.84×` faster than C++20 TPDE Core**, **`5.47×` faster than Node.js V8**!
- Highlights: `xorSumU8_16K_SIMD` **`8.9 µs`** (`1.43×` TPDE, `12.82×` V8), `sumF64_4096_SIMD` **`4.6 µs`** (`2.72×` TPDE, `8.38×` V8), `reduceU8_16K` **`8.8 µs`** (`1.15×` TPDE, `7.80×` V8), `mathHypot4096` **`31.9 µs`** (`3.29×` TPDE, `7.36×` V8, 40-bit Barrett magic `remi`), `dotF64_4096_SIMD` **`7.3 µs`** (`2.78×` TPDE, `5.72×` V8), `fib26` **`863.2 µs`** (`1.26×` TPDE, `4.33×` V8), `softmax4096` **`61.0 µs`** (`1.18×` TPDE, `3.28×` V8), `sroaPhysics100K` **`195.6 µs`** (`2.65×` TPDE, `2.31×` V8).

## TypeScript Embedding SDK

```ts
import { createExocompSandbox } from "./src/sdk.ts";

const sandbox = await createExocompSandbox();
const res = await sandbox.runAgent(
  `
    const [price, tax] = await Promise.all([
      tools.pricing.getBase("SKU-1"),
      tools.pricing.getTaxRate("CA"),
    ]);
    return price * (1 + tax);
  `,
  {
    "pricing.getBase": async () => 100,
    "pricing.getTaxRate": async () => 0.08,
  },
);
// res = { status: "completed", value: 108, turns: 1, toolCalls: 2, snapshots: [...] }

// Compile a TypeScript numeric/SIMD kernel directly to 128-bit WASM SIMD with auto-marshaled TypedArrays:
const kern = await sandbox.compileKernel(`
  function dot(a: Float64Array, b: Float64Array, n: number): number {
    let s: number = 0; for (let i: number = 0; i < n; i++) s += a[i] * b[i]; return s;
  }
`);
const score = kern.fns.dot(new Float64Array([1, 2, 3, 4]), new Float64Array([5, 6, 7, 8]), 4); // 70
const advisor = sandbox.explain("function sq(x: number): number { return x * x; }");
sandbox.close();
```

## Testing & Distribution Packaging

```bash
# Run all 61 test suites (4-way differential, 100-file TS corpus, 210-program fuzzer, ASAN/UBSAN, Phase 2/3/5, CLI, SDK, C11/TS examples, dist FFI)
npm test

# Build self-contained SPEC 13.1 artifacts (dist/exocomp.wasm, dist/libexocomp.a, dist/exocomp.h)
npm run build:dist

# Verify @deft/accretive experiment ledger & guardrails
npm run accretive:check
```

## Documentation

- [AGENTS.md](AGENTS.md): Builder agent guide (Verin 5 Laws, TP7 `unit` template, VM perf idioms, 4-way differential harness).
- [docs/PLAN.md](docs/PLAN.md): Architecture, rationale, repo layout, and Phases 0–5 engineering plan.
- [docs/SPEC.md](docs/SPEC.md): Normative RFC-2119 specification (`JSVal`, `u32` slabs, Shapes, `Proxy`, Bytecode ISA, Verifier, Async Host ABI, `EXOC` Snapshots, AOT contract).
- [LEDGER.md](LEDGER.md): Immutable `@deft/accretive` experiment ledger (all accretive, banked, and dilutive bets).
