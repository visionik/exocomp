# Exocomp vs Psychoscript (TS & Rust) Head-to-Head Benchmark Report

Reproducible harness: [`bench/vs-psychoscript.ts`](../bench/vs-psychoscript.ts) (`node --experimental-strip-types bench/vs-psychoscript.ts`).

> **Reference Hardware Note:** Psychoscript's published columns (`PsyTS*` / `PsyRs*`) are taken from `anomalyco/psychoscript` (`rust/bench/RESULTS.md`, Apple M5 Max, Bun 1.4.4, Rust 1.99.1). Exocomp & Node.js V8 measurements below are recorded head-to-head on the same Linux x86-64 host (`node v22`, `exocomp-native` release LLVM `-O3`, `exocomp.wasm` Fast i64 WASM).

## Phase 1 Baseline (Before Phases 2–5 Optimizations)

### Cold Start & Footprint
| Metric | Exocomp (Linux x64) | Node.js V8 (Linux x64) | Psychoscript Rust (M5 ref) | Psychoscript TS/Bun (M5 ref) |
| --- | ---: | ---: | ---: | ---: |
| OS Cold Start (`return 1`) | **`5.83–6.83 ms`** *(ARM64: `2.26 ms`)* | `55.7–60.1 ms` | `2.00 ms` | `68.20 ms` |
| Standalone Binary Size | **`4.16 MiB`** (`38.7 KiB` JIT trampoline) | — | `10.80 MiB` | `84.55 MiB` (Bun) |
| Standalone WASM Size | **`2.24 MiB`** (`caps: none`) | — | — | — |

### 16-Workload Baseline Matrix
| Workload | Node V8 (ms) | Exocomp Native (ms) | Native Tier | Exocomp WASM (ms) | WASM Tier | PsyTS* (ms) | PsyRs* (ms) | Baseline Diagnosis |
| --- | ---: | ---: | --- | ---: | --- | ---: | ---: | --- |
| `numeric-loop` | `1.444` | **`3.825`** | `pure-verin-jit` | `4.408` | Tier 1 | `6.10` | `4.30` | Already beats PsyRs; modulo by `1000003` hits `fmod` instead of integer Barrett `remi` |
| `closure-recursion-fib22` | `0.573` | **`0.122`** | `pure-verin-jit` | **`0.320`** | Tier 1 | `2.00` | `1.60` | **4.7× faster than V8, 13.1× faster than PsyRs!** |
| `array-callbacks-50k` | `17.166` | — | `dyn-native` | — | Tier 0 | `43.80` | `11.30` | Gap: `Array.from({ length }, mapFn)` array-like + mapFn support needed |
| `destructuring-spread-50k` | `19.072` | — | `dyn-native` | — | Tier 0 | — | — | Same `Array.from({ length }, mapFn)` gap |
| `promise-fan-out-5k` | `2.927` | `9.053` | `dyn-native` | `78.707` | Tier 0 | `2.60` | `0.90` | Needs fast microtask/async-call path in Tier 0 VM |
| `tool-fan-out-1k` | `0.578` | — | — | `20.328` | `dyn-wasm` | `1.60` | `0.50` | All 1k parallel tool calls pass in 1 batch; needs native tool runner + fast replay/resume |
| `json-round-trip` | `28.972` | `746.492` | `dyn-native` | — | Tier 0 | `17.10` | `11.50` | Needs fast recursive JSON parse/stringify & arena string allocation |
| `generator-iteration` | `5.067` | — | `dyn-native` | — | Tier 0 | `2.20` | `1.20` | Gap: `for..of` on generator objects (`OBJ_GEN`) |
| `string-building` | `12.853` | — | `dyn-native` | — | Tier 0 | `6.60` | `3.20` | O(N²) string concat copies 1.25 GB; needs tail-extend / rope concat |
| `map-set-ops` | `12.868` | `304.280` | `dyn-native` | `1133.075` | Tier 0 | `5.90` | `4.70` | Needs hashed Map/Set fast path + `for..of` Map/Set optimization |
| `f32-fill-100kx10` | `3.896` | `2981.385` | `dyn-native` | — | Tier 0 | — | `28.80` | Missed JIT/WASM AOT: `const n = 100000; new Float32Array(n)` const-size propagation |
| `f32-matmul-4x4-10k` | `7.109` | `1267.271` | `dyn-native` | `2916.660` | Tier 0 | — | `23.60` | Missed JIT/WASM AOT: arrow helper `const multiply = (out, a, b) => ...` TypedArray param propagation |
| `vertex-transform-1kx60` | `2.024` | `798.658` | `dyn-native` | `1864.628` | Tier 0 | — | `10.60` | Missed JIT/WASM AOT: const-expr `new Float32Array(n * 3)` + `Math.cos`/`Math.sin` |
| `plugin-reducer-small` | `0.006` | — | — | `7.030` | `dyn-wasm` | `0.08` | `0.02` | Needs native compiled-bytecode cache + warm session/eval path |
| `plugin-reducer-padded` | `0.009` | — | — | `29.775` | `dyn-wasm` | `0.15` | `0.05` | Same: compiled-script cache + native tool dispatch |
| `plugin-reducer-100k` | `0.120` | — | — | — | — | `3.76` | `0.87` | Gap: 408 sequential `if { const s }` exceeded 255 regs; needs block-local register slot reuse |

---

*(Final post-optimization numbers will be appended below in Phase 6.)*
