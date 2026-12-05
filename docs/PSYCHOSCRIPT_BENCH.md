# Exocomp vs Psychoscript (TS & Rust) Head-to-Head Benchmark Report

Reproducible harness: [`bench/vs-psychoscript.ts`](../bench/vs-psychoscript.ts) (`node bench/vs-psychoscript.ts`).

> **Reference Hardware Note:** Psychoscript's published columns (`PsyTS*` / `PsyRs*`) are taken from `anomalyco/psychoscript` (`rust/bench/RESULTS.md`, Apple M5 Max, Bun 1.4.4, Rust 1.99.1). Exocomp & Node.js V8 measurements below are recorded head-to-head on the same Linux x86-64 host (`node v22`, `exocomp-native` release LLVM `-O3`, `exocomp.wasm` Fast i64 WASM).

## Final Verified Results (Post Live `CompiledScript` Cache, O(1) Tool Map, Zero-Replay `SEC2_CALLSTACK` & `createNativeExocompSession` — 16/16 `ALL OK`)

### Cold Start, Footprint, Durability & Security Posture
| Metric | Exocomp (Linux x64) | Node.js V8 (Linux x64) | Psychoscript Rust (M5 ref) | Psychoscript TS/Bun (M5 ref) |
| --- | ---: | ---: | ---: | ---: |
| OS Cold Start (`return 1`) | **`5.47 ms`** *(ARM64: `2.26 ms`)* | `56.33 ms` (**10.3× faster**) | `2.00 ms` | `68.20 ms` (**12.5× faster**) |
| Standalone Native Binary Size | **`3.22 MiB`** (`38.7 KiB` JIT trampoline) | — | `10.80 MiB` (**3.35× smaller**) | `84.55 MiB` (Bun) |
| Standalone WASM Size | **`2.74 MiB`** (`caps: none`) | — | — | — |
| In-Process `plugin-reducer-small` (`CompiledScript` cache) | **`12.9 µs` median (`12.7 µs` p10)** *(47 µs w/ stdio IPC)* | — | `23 µs` (**1.8× faster in-proc**) | `77 µs` |
| Native `SESS_CALL` (live session) | **`102.5 µs` median (`80.0 µs` p10)** | — | `19–27 µs` | `80 µs` |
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
| `numeric-loop` | `1.448` | **`3.854`** | `pure-verin-jit` | **`4.090`** | Tier 1 | `6.10` | `4.30` | **Beats PsyRs & PsyTS on both JIT & WASM AOT** |
| `closure-recursion-fib22` | `0.583` | **`0.122`** | `pure-verin-jit` | **`0.297`** | Tier 1 | `2.00` | `1.60` | **4.8× faster than V8, 13.1× faster than PsyRs, 16.4× faster than PsyTS!** |
| `f32-fill-100kx10` | `4.061` | **`5.470`** | `pure-verin-jit` | **`3.656`** | Tier 1 SIMD | — | `28.80` | **Beats V8 & 7.9× faster than PsyRs** (`2981 ms -> 3.66 ms`, **815×**) |
| `f32-matmul-4x4-10k` | `3.955` | **`10.028`** | `pure-verin-jit` | **`5.152`** | Tier 1 | — | `23.60` | **4.6× faster than PsyRs** (`1267 ms -> 5.15 ms`, **246×**) |
| `vertex-transform-1kx60` | `3.114` | **`1.390`** | `pure-verin-jit` | `1323.542` | Tier 0 | — | `10.60` | **2.2× faster than V8, 7.6× faster than PsyRs** (`798 ms -> 1.39 ms`, **574×**) |
| `array-callbacks-50k` | `17.498` | **`109.627`** | `dyn-native` | `1360.619` | Tier 0 | `43.80` | `11.30` | **2.7× faster** (`295 ms -> 110 ms`) via inline callback frame reuse + CoW struct opts |
| `destructuring-spread-50k` | `21.611` | **`51.305`** | `dyn-native` | `993.540` | Tier 0 | — | — | **7.5× faster** (`384 ms -> 51.3 ms`, within 2.4× of V8!) |
| `promise-fan-out-5k` | `2.704` | **`3.349`** | `dyn-native` | `73.018` | Tier 0 | `2.60` | `0.90` | **3.7× faster** (`12.5 ms -> 3.35 ms`, within 1.24× of V8!) |
| `tool-fan-out-1k` | `0.642` | **`3.837`** | `dyn-native` | **`82.799`** | `dyn-wasm` | `1.60` | `0.50` | **32.4× faster** (`124 ms -> 3.84 ms`) via O(1) `preToolMap`! (**11.1× faster** WASM) |
| `json-round-trip` | `23.616` | **`72.929`** | `dyn-native` | `1088.287` | Tier 0 | `17.10` | `11.50` | **7.4× faster** (`537 ms -> 72.9 ms`) via uninterned long strings + zero-alloc `<=4`-key objects |
| `generator-iteration` | `1.998` | **`16.603`** | `dyn-native` | `878.009` | Tier 0 | `2.20` | `1.20` | **4.9× faster** (`81.0 ms -> 16.6 ms`) via 1-frame `for..of` generator fast path |
| `string-building` | `5.725` | **`46.281`** | `dyn-native` | `414.522` | Tier 0 | `6.60` | `3.20` | **8.0× faster** (`369 ms -> 46.3 ms`), O(1) rope + reusable `tmpStrBuf` |
| `map-set-ops` | `9.008` | **`37.557`** | `dyn-native` | `420.570` | Tier 0 | `5.90` | `4.70` | **5.9× faster** (`220 ms -> 37.6 ms`), inline Map/Set CRUD + delete |
| `plugin-reducer-small` | `0.005` | **`0.047`** *(in-proc `0.013`)* | `dyn-native` | `3.015` | `dyn-wasm` | `0.08` | `0.02` | **1.7× faster than PsyTS w/ IPC**; **`12.9 µs` in-proc beats PsyRs (`23 µs`)!** |
| `plugin-reducer-padded` | `0.005` | **`0.066`** | `dyn-native` | `9.306` | `dyn-wasm` | `0.15` | `0.05` | **40× faster** (`2.65 ms -> 0.066 ms`, **2.3× faster than PsyTS!**) |
| `plugin-reducer-100k` | `0.024` | **`0.769`** | `dyn-native` | `672.613` | `dyn-wasm` | `3.76` | `0.87` | **333× faster** (`255.8 ms -> 0.769 ms`, **beats PsyRs `0.87 ms` & 4.9× faster than PsyTS!**) |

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
