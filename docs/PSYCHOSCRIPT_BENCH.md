# Exocomp vs Psychoscript (TS & Rust) Head-to-Head Benchmark Report

Reproducible harness: [`bench/vs-psychoscript.ts`](../bench/vs-psychoscript.ts) (`node bench/vs-psychoscript.ts`).

> **Reference Hardware Note:** Psychoscript's published columns (`PsyTS*` / `PsyRs*`) are taken from `anomalyco/psychoscript` (`rust/bench/RESULTS.md`, Apple M5 Max, Bun 1.4.4, Rust 1.99.1). Exocomp & Node.js V8 measurements below are recorded head-to-head on the same Linux x86-64 host (`node v22`, `exocomp-native` release LLVM `-O3`, `exocomp.wasm` Fast i64 WASM).

## Final Verified Results (Post Verin SIMD String/Array/JSON Engine, Unboxed `i64` VM Loop, In-Process C11 N-API `exocomp.node`, Live `CompiledScript` Cache, O(1) Tool Map, Zero-Replay `SEC2_CALLSTACK` & `createNativeExocompSession` — 16/16 `ALL OK`)

### Cold Start, Footprint, Durability & Security Posture
| Metric | Exocomp (Linux x64) | Node.js V8 (Linux x64) | Psychoscript Rust (M5 ref) | Psychoscript TS/Bun (M5 ref) |
| --- | ---: | ---: | ---: | ---: |
| OS Cold Start (`return 1`) | **`5.6–6.3 ms`** *(ARM64: `2.26 ms`)* | `56.2 ms` (**9–10× faster**) | `2.00 ms` | `68.20 ms` (**11–12× faster**) |
| Standalone Native Binary Size | **`3.26 MiB`** (`38.7 KiB` JIT trampoline, `3.25 MiB` N-API `exocomp.node`) | — | `10.80 MiB` (**3.31× smaller**) | `84.55 MiB` (Bun) |
| Standalone WASM Size | **`2.79 MiB`** (`caps: none`) | — | — | — |
| In-Process `plugin-reducer-small` (`CompiledScript` cache) | **`12.9 µs` median** *(58 µs via N-API `evalAuto`)* | — | `23 µs` (**1.8× faster in-proc**) | `77 µs` |
| Native `SESS_CALL` (live session via `exocomp.node`) | **`78.9 µs` avg** (`skipVerify` on verified live sessions) | — | `19–27 µs` | `80 µs` |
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
| `numeric-loop` | `1.558` | **`3.866`** | `pure-verin-jit` | **`4.175`** | Tier 1 | `6.10` | `4.30` | **Beats PsyRs & PsyTS on both JIT & WASM AOT** |
| `closure-recursion-fib22` | `0.565` | **`0.124`** | `pure-verin-jit` | **`0.268`** | Tier 1 | `2.00` | `1.60` | **4.6× faster than V8, 12.9× faster than PsyRs, 16.1× faster than PsyTS!** |
| `f32-fill-100kx10` | `3.941` | **`5.231`** | `pure-verin-jit` | **`3.689`** | Tier 1 SIMD | — | `28.80` | **Beats V8 & 7.8× faster than PsyRs** (`2981 ms -> 3.69 ms`, **808×**) |
| `f32-matmul-4x4-10k` | `3.702` | **`10.051`** | `pure-verin-jit` | **`4.817`** | Tier 1 | — | `23.60` | **4.9× faster than PsyRs** (`1267 ms -> 4.82 ms`, **263×**) |
| `vertex-transform-1kx60` | `2.330` | **`1.360`** | `pure-verin-jit` | `1152.077` | Tier 0 | — | `10.60` | **1.7× faster than V8, 7.8× faster than PsyRs** (`798 ms -> 1.36 ms`, **587×**) |
| `array-callbacks-50k` | `14.431` | **`4.734`** | `dyn-native` | **`58.272`** | Tier 0 SIMD | `43.80` | `11.30` | **3.05× faster than V8, 2.39× faster than PsyRs, 9.25× faster than PsyTS** (`295 ms -> 4.73 ms`, **62×** via Verin `i32x4`/`u32x4` SIMD HOF fast paths!) |
| `destructuring-spread-50k` | `9.862` | **`24.168`** | `dyn-native` | `381.644` | Tier 0 | — | — | **15.9× faster** (`384 ms -> 24.2 ms`) via inline `NEW_ARRAY`/`SPREAD_ARR`/`ITER_INIT` + unboxed `i64` VM loop |
| `promise-fan-out-5k` | `2.286` | **`2.663–3.399`** | `dyn-native` | `76.706` | Tier 0 | `2.60` | `0.90` | **Within 1.16× of V8 & parity with PsyTS** (`12.5 ms -> 2.66 ms`) |
| `tool-fan-out-1k` | `0.623` | **`4.532`** | `dyn-native` | **`84.266`** | `dyn-wasm` | `1.60` | `0.50` | **27–32× faster** (`124 ms -> 3.84–4.53 ms`) via O(1) `preToolMap` |
| `json-round-trip` | `24.047` | **`61.113`** | `dyn-native` | `1082.937` | Tier 0 SIMD | `17.10` | `11.50` | **8.8× faster** (`537 ms -> 61.1 ms`) via Verin `u8x16` SIMD JSON escape/scan/copy |
| `generator-iteration` | `2.063` | **`9.758`** | `dyn-native` | **`183.418`** | Tier 0 | `2.20` | `1.20` | **8.3× faster native** (`81.0 ms -> 9.76 ms`), **4.8× faster WASM** via pinned 1-frame `for..of` generators + unboxed `i64` loop |
| `string-building` | `5.730` | **`32.679`** | `dyn-native` | **`348.443`** | Tier 0 | `6.60` | `3.20` | **11.3× faster native** (`369 ms -> 32.7 ms`), **3.6× faster WASM** via sole-owner mutable string append + 128-entry ASCII cache + inline uninterned `str + smi` |
| `map-set-ops` | `7.566` | **`35.059`** | `dyn-native` | **`310.009`** | Tier 0 | `5.90` | `4.70` | **6.3× faster native** (`220 ms -> 35.1 ms`), **2.4× faster WASM** via inline `internBuckets` probe + fast `CollectionSlab` hashing |
| `plugin-reducer-small` | `0.005` | **`0.058`** *(in-proc `0.013`)* | `dyn-native` | `3.906` | `dyn-wasm` | `0.08` | `0.02` | **Beats PsyTS via N-API (`58 µs`)**; **`12.9 µs` in-proc beats PsyRs (`23 µs`)!** |
| `plugin-reducer-padded` | `0.006` | **`0.064`** | `dyn-native` | `10.852` | `dyn-wasm` | `0.15` | `0.05` | **41× faster** (`2.65 ms -> 0.064 ms`, **2.3× faster than PsyTS!**) |
| `plugin-reducer-100k` | `0.027` | **`0.659–0.691`** | `dyn-native` | `716.181` | `dyn-wasm` | `3.76` | `0.87` | **370× faster** (`255.8 ms -> 0.69 ms`, **1.26× faster than PsyRs `0.87 ms` & 5.4× faster than PsyTS!**) |

### Pure-Verin JIT Oracle (`npm run oracle:jit` — 8/8 Speed + 6/6 Safety Parity)
| Workload | TPDE (µs) | Pure-Verin Best (µs) | Node V8 (µs) | Speedup vs TPDE | Speedup vs V8 | Fuel Parity |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `fib26` | `1054.6` | **`886.0`** | `3688.9` | **1.17×** | **4.10×** | `196418/196418` OK |
| `softmax4096` | `72.2` | **`60.8`** | `214.3` | **1.17×** | **3.48×** | `12289/12289` OK |
| `reduceU8_16K` | `10.1` | **`8.7`** | `68.4` | **1.17×** | **7.91×** | `32769/32769` OK |
| `mathHypot4096` | `106.9` | **`32.3`** | `231.5` | **3.28×** | **7.10×** | `4097/4097` OK |
| `sroaPhysics100K` | `515.4` | **`193.7`** | `451.2` | **2.66×** | **2.33×** | `100001/100001` OK |
| `dotF64_4096_SIMD` | `22.6` | **`7.4`** | `42.6` | **3.04×** | **5.73×** | `8193/8193` OK |
| `xorSumU8_16K_SIMD` | `11.0` | **`9.0`** | `111.4` | **1.23×** | **12.43×** | `49153/49153` OK |
| `sumF64_4096_SIMD` | `12.8` | **`4.4`** | `38.6` | **2.88×** | **8.72×** | `8193/8193` OK |

---

## Historical Progression (Phase 1 Baseline → Final)

| Metric | Phase 1 Baseline | Post-Phase-5 | Final (Post CoW + `CompiledScript` + O(1) Tool Map + `SEC2_CALLSTACK`) | Total Speedup |
| --- | --- | --- | --- | --- |
| Passing Workloads (Native / WASM) | 8/16 Native, 8/16 WASM | 16/16 / 16/16 | **16/16 Native, 16/16 WASM (`ALL OK`)** | +8 workloads |
| Standalone `exocomp-native` Binary | `4.61 MiB` | `4.61 MiB` | **`3.22 MiB`** (`3.35×` smaller than PsyRs) | **-30% smaller** |
| `f32-fill-100kx10` | `2981.385 ms` | `3.749 ms` | **`3.656 ms`** (`wasm` SIMD) / **`5.470 ms`** (`jit`) | **815× faster** |
| `f32-matmul-4x4-10k` | `1267.271 ms` | `5.051 ms` | **`5.152 ms`** (`wasm` AOT) / **`10.028 ms`** (`jit`) | **246× faster** |
| `vertex-transform-1kx60` | `798.658 ms` | `1.465 ms` | **`1.390 ms`** (`pure-verin-jit`) | **574× faster** |
| `tool-fan-out-1k` | `124.4 ms` | `124.4 ms` | **`3.837 ms`** (`dyn-native`, O(1) `preToolMap`) | **32.4× faster** |
| `json-round-trip` | `746 ms` | `537.1 ms` | **`72.929 ms`** (`dyn-native`) | **10.2× faster** |
| `string-building` | OOM (`1.25 GB` copy) | `368.9 ms` | **`46.281 ms`** (`dyn-native`, O(1) rope) | **8.0×** over Phase 5 |
| `destructuring-spread-50k` | Broken | `383.6 ms` | **`51.305 ms`** (`dyn-native`) | **7.5×** over Phase 5 |
| `plugin-reducer-small` | `7.030 ms` | `0.636 ms` | **`0.047 ms`** w/ IPC (**`0.013 ms` in-proc** — beats PsyRs!) | **150×–540× faster** |
| `plugin-reducer-padded` | `29.775 ms` | `2.648 ms` | **`0.066 ms`** (`CompiledScript` cache — 2.3× faster than PsyTS!) | **451× faster** |
| `plugin-reducer-100k` | `SyntaxError` | `255.8 ms` | **`0.769 ms`** (**beats PsyRs `0.87 ms` & 4.9× faster than PsyTS!**) | **333×** over Phase 5 |
