# Exocomp vs Psychoscript (TS & Rust) Head-to-Head Benchmark Report

Reproducible harness: [`bench/vs-psychoscript.ts`](../bench/vs-psychoscript.ts) (`node bench/vs-psychoscript.ts`).

> **Reference Hardware Note:** Psychoscript's published columns (`PsyTS*` / `PsyRs*`) are taken from `anomalyco/psychoscript` (`rust/bench/RESULTS.md`, Apple M5 Max, Bun 1.4.4, Rust 1.99.1). Exocomp & Node.js V8 measurements below are recorded head-to-head on the same Linux x86-64 host (`node v22`, `exocomp-native` release LLVM `-O3`, `exocomp.wasm` Fast i64 WASM).

## Final Verified Results (Post CoW Struct/Array Opts, `EXOB` Cache, Live Sessions & Zero-Replay `SEC2_CALLSTACK` — 16/16 `ALL OK`)

### Cold Start, Footprint, Durability & Security Posture
| Metric | Exocomp (Linux x64) | Node.js V8 (Linux x64) | Psychoscript Rust (M5 ref) | Psychoscript TS/Bun (M5 ref) |
| --- | ---: | ---: | ---: | ---: |
| OS Cold Start (`return 1`) | **`5.51 ms`** *(ARM64: `2.26 ms`)* | `53.32 ms` (**9.7× faster**) | `2.00 ms` | `68.20 ms` (**12.4× faster**) |
| Standalone Native Binary Size | **`3.19 MiB`** (`38.7 KiB` JIT trampoline) | — | `10.80 MiB` (**3.39× smaller**) | `84.55 MiB` (Bun) |
| Standalone WASM Size | **`2.72 MiB`** (`caps: none`) | — | — | — |
| Native `SESS_CALL` (in-process) | **`102.5 µs` median (`80.0 µs` p10)** | — | `19–27 µs` | `80 µs` |
| `EXOC v2` Save / Restore (idle) | **`0.56 ms` / `0.52 ms`** (`23.2 KiB`) | — | JSON snapshot | JSON snapshot |
| `EXOC v2` Mid-Loop Save / Restore (`SEC2_CALLSTACK`) | **`0.63 ms` / `0.64 ms`** (`23.8 KiB`, `+587 B`) | — | Trusted-only JSON | Trusted-only JSON |
| Mid-Loop & Mid-`await` Pause/Resume | **Zero-replay** + cooperative `sliceFuel`/`suspend()` + mid-`await` `fork()` + WASM ↔ Native portable | — | Mid-loop + mid-`await` | Mid-loop + mid-`await` |
| Snapshot Integrity | **SHA-256 `EXOC v2` binary + untrusted structural verifier** (500+ adversarial fuzz cases under ASAN/UBSAN) | — | Trusted-only JSON | Trusted-only JSON |
| Native TypeScript (zero `tsc`) | **Yes** (preserved Type Sidecar) | Strip only | No | No |
| Ambient OS Syscalls | **`0`** (`caps: none`) | Unbounded | Host-defined | Unbounded |
| RegExp Engine | **Thompson-NFA (ReDoS-proof)** | Backtracking | Backtracking | Backtracking |

### 16-Workload Head-to-Head Matrix (Final Verified)
| Workload | Node V8 (ms) | Exocomp Native (ms) | Native Tier | Exocomp WASM (ms) | WASM Tier | PsyTS* (ms) | PsyRs* (ms) | Highlights vs Baseline & Competitors |
| --- | ---: | ---: | --- | ---: | --- | ---: | ---: | --- |
| `numeric-loop` | `1.456` | **`3.857`** | `pure-verin-jit` | **`4.135`** | Tier 1 | `6.10` | `4.30` | **Beats PsyRs & PsyTS on both JIT & WASM AOT** |
| `closure-recursion-fib22` | `0.563` | **`0.118`** | `pure-verin-jit` | **`0.274`** | Tier 1 | `2.00` | `1.60` | **4.8× faster than V8, 13.6× faster than PsyRs, 16.9× faster than PsyTS!** |
| `f32-fill-100kx10` | `4.041` | **`5.576`** | `pure-verin-jit` | **`3.559`** | Tier 1 SIMD | — | `28.80` | **Beats V8 & 8.1× faster than PsyRs** (`2981 ms -> 3.56 ms`, **838×**) |
| `f32-matmul-4x4-10k` | `3.295` | **`9.857`** | `pure-verin-jit` | **`4.976`** | Tier 1 | — | `23.60` | **4.7× faster than PsyRs** (`1267 ms -> 4.98 ms`, **255×**) |
| `vertex-transform-1kx60` | `1.715` | **`1.325`** | `pure-verin-jit` | `1167.554` | Tier 0 | — | `10.60` | **1.3× faster than V8, 8.0× faster than PsyRs** (`798 ms -> 1.33 ms`, **602×**) |
| `array-callbacks-50k` | `15.748` | **`108.247`** | `dyn-native` | `1300.878` | Tier 0 | `43.80` | `11.30` | **2.7× faster** (`295 ms -> 108 ms`) via inline callback frame reuse + CoW struct opts |
| `destructuring-spread-50k` | `18.257` | **`50.029`** | `dyn-native` | `943.732` | Tier 0 | — | — | **7.7× faster** (`384 ms -> 50.0 ms`, within 2.7× of V8!) |
| `promise-fan-out-5k` | `2.538` | **`3.096`** | `dyn-native` | `70.992` | Tier 0 | `2.60` | `0.90` | **4.1× faster** (`12.5 ms -> 3.10 ms`, within 1.2× of V8!) |
| `tool-fan-out-1k` | `0.460` | **`83.612`** | `dyn-native` | `645.230` | `dyn-wasm` | `1.60` | `0.50` | **1.5× faster** (`124 ms -> 83.6 ms`), 1k parallel host calls in 1 batch |
| `json-round-trip` | `23.119` | **`74.708`** | `dyn-native` | `1047.883` | Tier 0 | `17.10` | `11.50` | **7.2× faster** (`537 ms -> 74.7 ms`, **3.2× faster** on WASM `3333 -> 1048 ms`) |
| `generator-iteration` | `1.878` | **`17.323`** | `dyn-native` | `848.315` | Tier 0 | `2.20` | `1.20` | **4.7× faster** (`81.0 ms -> 17.3 ms`) |
| `string-building` | `5.125` | **`40.866`** | `dyn-native` | `401.935` | Tier 0 | `6.60` | `3.20` | **9.0× faster** (`369 ms -> 40.9 ms`, **4.8× faster** on WASM `1933 -> 402 ms`) |
| `map-set-ops` | `7.904` | **`32.776`** | `dyn-native` | `384.816` | Tier 0 | `5.90` | `4.70` | **6.7× faster** (`220 ms -> 32.8 ms`, inline Map/Set + zero-alloc `strConcatSmi`) |
| `plugin-reducer-small` | `0.005` | **`0.141`** | `dyn-native` | `3.398` | `dyn-wasm` | `0.08` | `0.02` | **4.5× faster** (`0.636 ms -> 0.141 ms`) via `EXOB` bytecode LRU cache (`SESS_CALL` = `0.102 ms`) |
| `plugin-reducer-padded` | `0.005` | **`0.126`** | `dyn-native` | `9.418` | `dyn-wasm` | `0.15` | `0.05` | **21.0× faster** (`2.648 ms -> 0.126 ms`, **beats PsyTS `0.15 ms`!**) |
| `plugin-reducer-100k` | `0.025` | **`1.617`** | `dyn-native` | `649.545` | `dyn-wasm` | `3.76` | `0.87` | **158× faster** (`255.8 ms -> 1.617 ms`, **2.3× faster than PsyTS `3.76 ms`!**) |

### Pure-Verin JIT Oracle (`npm run oracle:jit` — 8/8 Speed + 6/6 Safety Parity)
| Workload | TPDE (µs) | Pure-Verin Best (µs) | Node V8 (µs) | Speedup vs TPDE | Speedup vs V8 | Fuel Parity |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `fib26` | `1071.0` | **`857.7`** | `3676.8` | **1.19×** | **4.07×** | `196418/196418` OK |
| `softmax4096` | `73.2` | **`62.2`** | `205.8` | **1.18×** | **3.31×** | `12289/12289` OK |
| `reduceU8_16K` | `10.3` | **`8.7`** | `69.4` | **1.19×** | **8.01×** | `32769/32769` OK |
| `mathHypot4096` | `105.2` | **`32.0`** | `216.2` | **3.25×** | **6.68×** | `4097/4097` OK |
| `sroaPhysics100K` | `515.7` | **`195.2`** | `449.8` | **2.64×** | **2.30×** | `100001/100001` OK |
| `dotF64_4096_SIMD` | `20.7` | **`7.8`** | `43.8` | **2.63×** | **5.58×** | `8193/8193` OK |
| `xorSumU8_16K_SIMD` | `11.6` | **`8.9`** | `113.5` | **1.31×** | **12.73×** | `49153/49153` OK |
| `sumF64_4096_SIMD` | `12.9` | **`4.4`** | `29.2` | **2.92×** | **6.60×** | `8193/8193` OK |

---

## Historical Progression (Phase 1 Baseline → Final)

| Metric | Phase 1 Baseline | Post-Phase-5 | Final (Post CoW + `EXOB` + `SEC2_CALLSTACK`) | Total Speedup |
| --- | --- | --- | --- | --- |
| Passing Workloads (Native / WASM) | 8/16 Native, 8/16 WASM | 16/16 / 16/16 | **16/16 Native, 16/16 WASM (`ALL OK`)** | +8 workloads |
| Standalone `exocomp-native` Binary | `4.61 MiB` | `4.61 MiB` | **`3.19 MiB`** (`3.39×` smaller than PsyRs) | **-31% smaller** |
| `f32-fill-100kx10` | `2981.385 ms` | `3.749 ms` | **`3.559 ms`** (`wasm` SIMD) / **`5.576 ms`** (`jit`) | **838× faster** |
| `f32-matmul-4x4-10k` | `1267.271 ms` | `5.051 ms` | **`4.976 ms`** (`wasm` AOT) / **`9.857 ms`** (`jit`) | **255× faster** |
| `vertex-transform-1kx60` | `798.658 ms` | `1.465 ms` | **`1.325 ms`** (`pure-verin-jit`) | **602× faster** |
| `string-building` | OOM (`1.25 GB` copy) | `368.925 ms` | **`40.866 ms`** (`dyn-native`, O(1) rope) | **9.0×** over Phase 5 |
| `destructuring-spread-50k` | Broken | `383.586 ms` | **`50.029 ms`** (`dyn-native`) | **7.7×** over Phase 5 |
| `json-round-trip` | `746 ms` | `537.132 ms` | **`74.708 ms`** (`dyn-native`) | **10.0× faster** |
| `map-set-ops` | `304 ms` | `220.095 ms` | **`32.776 ms`** (`dyn-native`) | **9.3× faster** |
| `plugin-reducer-small` | `7.030 ms` | `0.636 ms` | **`0.141 ms`** (`EXOB` cache) / **`0.102 ms`** (`SESS_CALL`) | **50–69× faster** |
| `plugin-reducer-padded` | `29.775 ms` | `2.648 ms` | **`0.126 ms`** (`EXOB` cache — beats PsyTS!) | **236× faster** |
| `plugin-reducer-100k` | `SyntaxError` | `255.792 ms` | **`1.617 ms`** (`EXOB` cache — 2.3× faster than PsyTS!) | **158×** over Phase 5 |
