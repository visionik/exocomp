# Exocomp Accretive Ledger

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `EXOCOMP_BETS=+name,-other` · `EXOCOMP_BETS=all` (skips `dilutive`) · `EXOCOMP_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 13 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 0 | `false` |
| **Dilutive** (rejected tombstones) | 2 | `false` |

## Unit Economics Scorecard

- **Scorecard version:** `1.0`
- **Minimum sample floor:** `12`

| Kind | Metric | Direction | Rule |
|---|---|---|---|
| Guardrail | `parityPassRate` | higher | 4-way parity (Safe WASM == Fast WASM == LLVM Native == Node.js V8) must remain 100% |
| Guardrail | `artifactBytes` | lower | Fast WASM artifact size must not bloat excessively |
| Objective | `benchMs` | lower | Total wall time across multi-workload JS/TS runtime benchmark suite |
| Objective | `p95EvalUs` | lower | p95 single-program evaluation latency |
| Objective | `compileMs` | lower | Verin + LLVM native build compile latency |
| Objective | `dxAxScore` | higher | Automated DX/AX/CLI capability & ergonomics scorecard (0..100) |

## Accretive (Live Defaults) (13)

| Bet | Metric | Evidence |
|---|---|---|
| `vmHotpathOutlineAndSelfClos` | benchMs, p95EvalUs, compileMs | paired n=15 (warmup=1, alpha=0.05): benchMs 183.2->94.6ms (-48.3%, 95% CI [-95.7,-81.4]ms, p<0.0001; Fast WASM -49.8%, Native -44.8%), p95EvalUs -70.2%, proxyTraps 104.5->12.4ms (8.4x), compileMs 65.4->54.8s (-16.2%), parity 100%. |
| `exocompCliAndStdio` | dxAxScore, parityPassRate | test/cli.test.ts 7/7 checks PASS: dxAxScore 0->100/100 (eval, run, check+static tool manifest, AX hints, content-addressed cache, --stdio NDJSON), parity 100%. |
| `vmSmiFastOpsAndLazyLine` | benchMs, p95EvalUs | paired n=15 (warmup=1, alpha=0.05) vs Cycle 1: benchMs 94.6->74.2ms (-21.5%, 95% CI [-27.5,-13.3]ms, p=0.000024; Fast WASM -22.1%, Native -20.4%), p95EvalUs -43.3%, arithLoop -39%, fibRec -22%, compileMs -0.4%, parity 100%. |
| `polymorphicIc4Slot` | benchMs, polyShapes | paired n=15 (warmup=1, alpha=0.05) vs Cycle 2A: benchMs 74.2->69.3ms (-6.7%, 95% CI [-6.9,-3.0]ms, p=0.000071; Fast WASM -5.5%, Native -9.2%), polyShapes -21.7%, compileMs -6.0%, parity 100%. |
| `exocompInspectAndBenchCli` | dxAxScore, parityPassRate | test/cli.test.ts 8/8 checks PASS: dxAxScore=100/100, verified inspectJs + exocomp inspect + exocomp bench (p50=1.30ms) + --stdio inspect, parity 100%, caps: none. |
| `vmSuperinstructionsAndDirectRegs` | benchMs, p95EvalUs | paired n=15 (warmup=1, alpha=0.05) vs Cycle 2: benchMs 69.3->59.4ms (-14.3%, 95% CI [-11.1,-8.7]ms, p<0.0001; Fast WASM -14.4%, Native -14.0%), p95EvalUs -19.9%, arithLoop 16.5->10.0ms (-39%), compileMs 53.0s, parity 100%. |
| `phase2TestsAndTsCorpus` | parityPassRate, dxAxScore | test/phase2.test.ts (4-way + ReDoS (a+)+b x35 21.3ms across 3 engines) and test/corpus.test.ts (32/32 standalone .ts files 4-way parity Safe==Fast==Native==V8) PASS 100%; uncovered & fixed 5 spec bugs (encodeURIComponent %20, String.indexOf fromIndex, arbitrary-depth super, for(let) upval close, insertion-order RFC-8259 JSON.parse); benchMs 59.4ms. |
| `vmCmpJmpAndShiftSmiFusion` | benchMs, p95EvalUs | paired n=15 (warmup=1, alpha=0.05) vs Cycle 3: benchMs 59.4->57.7ms (-2.9%, 95% CI [-3.02,-0.46]ms, paired p=0.0113; Fast WASM -3.8%, Native -1.0%), arithLoop 10.0->8.4ms (-16.1%), fibRec 12.0->10.7ms (-10.5%), compileMs -1.4%, parity 100%. |
| `phase3AsyncGenAndToolBatch` | parityPassRate, dxAxScore | test/phase3.test.ts 3/3 PASS across Safe WASM, Fast WASM, LLVM Native: async/await, Promises (then/catch/finally/new Promise/all/race/allSettled), bidirectional generators, parallel Promise.all tool batching. Sync bench non-inferior (59.4->59.9ms, Fast +0.1%, p=0.65), parity 100%. |
| `phase3BinarySnapshotAndStdioSession` | dxAxScore, parityPassRate | test/phase3.test.ts PASS: bit-identical EXOC v1 binary snapshots across Safe & Fast WASM, 1-bit tamper rejected with SnapshotCorrupted (SHA-256), cross-process --stdio spawn->snapshot->restore->resume completes cleanly, caps: none. |
| `phase5TsGuidedWasmAndLlvmAot` | benchMs, parityPassRate | test/phase5-aot.test.ts 3/3 PASS: pure-Verin WASM 1.0 AOT emits 504B .wasm (byte-identical Safe==Fast) achieving 549x-612x speedup over Tier 0 VM (67.1ms->0.12ms) with 100% V8/VM parity + sound Tier 0 fallback; LLVM IR passes opt -passes=verify & clang -O3 parity. Tier 0 sync bench non-inferior (paired n=15: 59.9->60.0ms, +0.2%, p=0.9200; Fast WASM -0.7%), parity 100%. |
| `differentialAstFuzzer200` | parityPassRate | test/fuzz.test.ts 210/210 seeded programs PASS 4-way (Safe == Fast == Native == V8). Caught & fixed 2 real IR compiler bugs in src/ir.verin: per-iteration loop body let/const upvalue closing (emitCloseLoopLocals) and short-circuit &&/\|\|/?? local-register aliasing. |
| `exocompAotAndDiffCli` | dxAxScore, parityPassRate | test/cli.test.ts PASS (dxAxScore=100/100): added exocomp aot (wasm/llvm + --out + WebAssembly.instantiate verified), exocomp diff (Exocomp vs V8 TS-stripped parity), and --stdio aot op. |

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (2)

| Bet | Metric | Evidence |
|---|---|---|
| `simdLexerAndBufCopy` | benchMs, lexerHeavy | FALSIFIED (paired n=15 vs Cycle 2B): benchMs 69.3->71.2ms (+2.7%, p=0.071; Fast WASM +1.5%, Native +5.2%, lexerHeavy +13%). Typical JS tokens have 1-byte space separators and short comments/strings where per-call SIMD helper + CPU-tier dispatch overhead outweighs 16B vector throughput. Reverted; reserve SIMD for >=64B bulk kernels. |
| `zeroAllocArrAndKeywordLex` | benchMs, lexerHeavy | FALSIFIED (paired n=15 vs Bet 3A): benchMs 60.7->61.8ms (+1.8%, p=0.32; Fast WASM +1.5%, Native +2.4%, lexerHeavy +2.8%, proxyTraps +7.0%). Inlining extra branches into vm.execute bloated I-cache and eager O(N^2) IC dedup added compile overhead. Reverted (retained only >=240 IC overflow safety guard). |
