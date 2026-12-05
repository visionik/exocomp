# Exocomp vs Psychoscript (TS & Rust) Head-to-Head Benchmark Report

Reproducible harness: [`bench/vs-psychoscript.ts`](../bench/vs-psychoscript.ts) (`node --experimental-strip-types bench/vs-psychoscript.ts`).

> **Reference Hardware Note:** Psychoscript's published columns (`PsyTS*` / `PsyRs*`) are taken from `anomalyco/psychoscript` (`rust/bench/RESULTS.md`, Apple M5 Max, Bun 1.4.4, Rust 1.99.1). Exocomp & Node.js V8 measurements below are recorded head-to-head on the same Linux x86-64 host (`node v22`, `exocomp-native` release LLVM `-O3`, `exocomp.wasm` Fast i64 WASM).

## Final Verified Results (Post Phases 1–6 — 16/16 `ALL OK`)

### Cold Start, Footprint & Security Posture
| Metric | Exocomp (Linux x64) | Node.js V8 (Linux x64) | Psychoscript Rust (M5 ref) | Psychoscript TS/Bun (M5 ref) |
| --- | ---: | ---: | ---: | ---: |
| OS Cold Start (`return 1`) | **`6.52 ms`** *(ARM64: `2.26 ms`)* | `55.44 ms` (**8.5× faster**) | `2.00 ms` | `68.20 ms` (**10.5× faster**) |
| Standalone Native Binary Size | **`4.61 MiB`** (`38.7 KiB` JIT trampoline) | — | `10.80 MiB` (**2.34× smaller**) | `84.55 MiB` (Bun) |
| Standalone WASM Size | **`2.44 MiB`** (`caps: none`) | — | — | — |
| Native TypeScript (zero `tsc`) | **Yes** (preserved Type Sidecar) | Strip only | No | No |
| Ambient OS Syscalls | **`0`** (`caps: none`) | Unbounded | Host-defined | Unbounded |
| Snapshot Integrity | **SHA-256 `EXOC v2` binary + verifier** | — | Trusted-only JSON | Trusted-only JSON |
| RegExp Engine | **Thompson-NFA (ReDoS-proof)** | Backtracking | Backtracking | Backtracking |

### 16-Workload Head-to-Head Matrix (Final Verified)
| Workload | Node V8 (ms) | Exocomp Native (ms) | Native Tier | Exocomp WASM (ms) | WASM Tier | PsyTS* (ms) | PsyRs* (ms) | Highlights vs Baseline & Competitors |
| --- | ---: | ---: | --- | ---: | --- | ---: | ---: | --- |
| `numeric-loop` | `1.443` | **`3.754`** | `pure-verin-jit` | **`4.101`** | Tier 1 | `6.10` | `4.30` | **Beats PsyRs & PsyTS on both JIT & WASM AOT** |
| `closure-recursion-fib22` | `0.591` | **`0.135`** | `pure-verin-jit` | **`0.304`** | Tier 1 | `2.00` | `1.60` | **4.4× faster than V8, 11.9× faster than PsyRs!** |
| `f32-fill-100kx10` | `3.943` | **`5.418`** | `pure-verin-jit` | **`3.749`** | Tier 1 SIMD | — | `28.80` | **Beats V8 & 7.7× faster than PsyRs** (`2981 ms -> 3.75 ms`, **795×**) |
| `f32-matmul-4x4-10k` | `7.236` | **`10.092`** | `pure-verin-jit` | **`5.051`** | Tier 1 | — | `23.60` | **Beats V8 & 4.7× faster than PsyRs** (`1267 ms -> 5.05 ms`, **251×**) |
| `vertex-transform-1kx60` | `2.024` | **`1.465`** | `pure-verin-jit` | `1845.860` | Tier 0 | — | `10.60` | **1.4× faster than V8, 7.2× faster than PsyRs** (`798 ms -> 1.47 ms`, **545×**) |
| `array-callbacks-50k` | `17.383` | `295.234` | `dyn-native` | `1627.777` | Tier 0 | `43.80` | `11.30` | `Array.from({length}, fn)` + O(N log N) merge sort + numeric fast path (was broken) |
| `destructuring-spread-50k` | `27.968` | `383.586` | `dyn-native` | `1385.287` | Tier 0 | — | — | 100% parity (was broken) |
| `promise-fan-out-5k` | `9.785` | `12.549` | `dyn-native` | `129.794` | Tier 0 | `2.60` | `0.90` | Near V8 parity on 5k concurrent async tasks |
| `tool-fan-out-1k` | `0.332` | `124.398` | `dyn-native` | `916.991` | `dyn-wasm` | `1.60` | `0.50` | 1k parallel host tool calls in 1 batch (`EVALT` native daemon) |
| `json-round-trip` | `26.287` | `537.132` | `dyn-native` | `3333.114` | Tier 0 | `17.10` | `11.50` | Single-builder `JSON.stringify` + zero-alloc `JSON.parse` (`746 ms -> 537 ms`) |
| `generator-iteration` | `3.230` | `80.956` | `dyn-native` | `906.080` | Tier 0 | `2.20` | `1.20` | Zero-alloc `for..of` on `HI_GEN` + `.drop()`/`.take()`/`.toArray()` (was broken) |
| `string-building` | `8.418` | `368.925` | `dyn-native` | `1932.772` | Tier 0 | `6.60` | `3.20` | O(1) immutable rope strings (`1.78 MiB` vs 1.25 GB OOM!) |
| `map-set-ops` | `14.316` | `220.095` | `dyn-native` | `729.000` | Tier 0 | `5.90` | `4.70` | Inline Map/Set CRUD + zero-alloc `strConcatSmi` (`304 ms -> 220 ms`) |
| `plugin-reducer-small` | `0.005` | `0.636` | `dyn-native` | `3.670` | `dyn-wasm` | `0.08` | `0.02` | **11.1× faster than Phase 1 WASM** via warm `exocomp-native` `EVALT` |
| `plugin-reducer-padded` | `0.005` | `2.648` | `dyn-native` | `16.762` | `dyn-wasm` | `0.15` | `0.05` | **11.2× faster than Phase 1 WASM** |
| `plugin-reducer-100k` | `0.028` | `255.792` | `dyn-native` | `1161.419` | `dyn-wasm` | `3.76` | `0.87` | Block-local slot recycling fixes 408-branch 255-reg limit (was SyntaxError) |

### Pure-Verin JIT Oracle (`npm run oracle:jit` — 8/8 Speed + 6/6 Safety Parity)
| Workload | TPDE (µs) | Pure-Verin Best (µs) | Node V8 (µs) | Speedup vs TPDE | Speedup vs V8 | Fuel Parity |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `fib26` | `1081.8` | **`866.0`** | `3727.8` | **1.25×** | **4.30×** | `196418/196418` OK |
| `softmax4096` | `73.7` | **`62.0`** | `207.3` | **1.19×** | **3.34×** | `12289/12289` OK |
| `reduceU8_16K` | `11.4` | **`9.0`** | `77.2` | **1.27×** | **8.63×** | `32769/32769` OK |
| `mathHypot4096` | `104.8` | **`32.6`** | `230.5` | **2.81×** | **6.18×** | `4097/4097` OK |
| `sroaPhysics100K` | `522.4` | **`200.5`** | `452.7` | **2.60×** | **2.26×** | `100001/100001` OK |
| `dotF64_4096_SIMD` | `20.5` | **`7.6`** | `43.9` | **2.69×** | **5.75×** | `8193/8193` OK |
| `xorSumU8_16K_SIMD` | `11.2` | **`8.8`** | `113.3` | **1.27×** | **12.84×** | `49153/49153` OK |
| `sumF64_4096_SIMD` | `12.8` | **`4.4`** | `39.6` | **2.89×** | **8.92×** | `8193/8193` OK |

---

## Phase 1 Baseline (Historical Reference, Before Phases 2–5)

| Metric | Phase 1 Baseline | Final Post-Phase-5 | Improvement |
| --- | --- | --- | --- |
| Passing Workloads (Native / WASM) | 8/16 Native, 8/16 WASM | **16/16 Native, 16/16 WASM (`ALL OK`)** | +8 workloads fixed/enabled |
| `f32-fill-100kx10` | `2981.385 ms` (`dyn-native`) | **`3.749 ms`** (`wasm` SIMD) / **`5.418 ms`** (`jit`) | **795× faster** |
| `f32-matmul-4x4-10k` | `1267.271 ms` (`dyn-native`) | **`5.051 ms`** (`wasm` AOT) / **`10.092 ms`** (`jit`) | **251× faster** |
| `vertex-transform-1kx60` | `798.658 ms` (`dyn-native`) | **`1.465 ms`** (`pure-verin-jit`) | **545× faster** |
| `string-building` | OOM (`1.25 GB` copy) | **`368.925 ms`** (`1.78 MiB`, O(1) rope) | OOM -> bounded |
| `plugin-reducer-small` | `7.030 ms` (`dyn-wasm`) | **`0.636 ms`** (`dyn-native` `EVALT`) | **11.1× faster** |
| `plugin-reducer-padded` | `29.775 ms` (`dyn-wasm`) | **`2.648 ms`** (`dyn-native` `EVALT`) | **11.2× faster** |
| `plugin-reducer-100k` | `SyntaxError` (>255 regs) | **`255.792 ms`** (`dyn-native`, `ALL OK`) | Fixed via block slot reuse |
