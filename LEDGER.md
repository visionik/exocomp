# Exocomp Accretive Ledger

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `EXOCOMP_BETS=+name,-other` · `EXOCOMP_BETS=all` (skips `dilutive`) · `EXOCOMP_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 16 | `true` |
| **Banked** (folded into core) | 21 | core |
| **Open Bets** (testing) | 0 | `false` |
| **Dilutive** (rejected tombstones) | 9 | `false` |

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

## Accretive (Live Defaults) (16)

| Bet | Metric | Evidence |
|---|---|---|
| `exocompInspectAndBenchCli` | dxAxScore, parityPassRate | test/cli.test.ts 8/8 checks PASS: dxAxScore=100/100, verified inspectJs + exocomp inspect + exocomp bench (p50=1.30ms) + --stdio inspect, parity 100%, caps: none. |
| `vmLazyClosTablesArenaAndHashedMapSet` | benchMs, p95EvalUs, parityPassRate | Paired n=15 (warmup=3) vs Cycle 9: benchMs 54.07->51.19ms (-5.32%, p=0.001142, CI95 [-4.39,-1.36]ms, significant!; combined Cycle 10: 52.41ms -3.07%, p=0.0134; Fast WASM 35.08-35.61ms -4.6%, Native 16.11-16.81ms -6.9%), mapSetJson 7.24->6.09ms (-15.9%), p95EvalUs -6.0%, compileMs +0.0%, parity 100%. |
| `phase5AotCrossFnMathAndLoops` | benchMs, parityPassRate | test/phase5-aot.test.ts 4/4 PASS: pure-Verin WASM 1.0 AOT (726B .wasm, byte-identical Safe==Fast) achieves 1,025x speedup over Tier 0 VM on cross-fn prime sieve + Math.sqrt/floor + break/continue (3.881ms->0.00379ms) with 100% V8/VM parity, LLVM opt -passes=verify + clang -O3 parity, and monotone fixed-point Tier 0 fallback; caught & fixed Tier 0 float Math.abs/min/max precision bugs. |
| `exocompSnapshotAndResumeCli` | dxAxScore, parityPassRate | test/cli.test.ts PASS (dxAxScore=100/100, warmStartupMs=956.6ms, benchP50=0.949ms): verified multi-turn `exocomp snapshot` -> EXOC .exoc file -> `exocomp resume` -> completed=42 and 1-bit tamper rejection (SnapshotCorrupted). |
| `phase5AotTypedArrayKernels` | benchMs, parityPassRate | test/phase5-aot.test.ts 5/5 PASS: pure-Verin WASM 1.0 AOT emits 448B .wasm with exported linear memory (byte-identical Safe==Fast) achieving 3,552x speedup over Tier 0 VM on Float64Array dot(256) (9.800ms->0.002759ms), 100% V8/VM/LLVM clang -O3 parity on dot, saxpyNorm, and prefixSumI32, and sound Tier 0 fallback on mismatched TypedArray types; zero edits to Tier 0 VM/arena/IR (parity 100%). |
| `exocompSchemaAndAgentDtsCli` | dxAxScore, parityPassRate | test/cli.test.ts PASS (dxAxScore=100/100, warmStartupMs=921.6ms, benchP50=0.928ms): verified `exocomp dts` generates nested TypeScript `declare const tools` declarations from static SPEC 5.2 tool manifest and refreshed README.md with verified benchmarks & 16 CLI commands. |
| `regexNfaPrefilterAndZeroSlotTest` | benchMs, p95EvalUs, parityPassRate | Back-to-back A/B n=15 (warmup=3): 2KB log scan + ReDoS x40 4.627->3.926ms (-15.2%, p<0.0001), 3-engine ReDoS (a+)+b x35 28.63->17.58ms (-38.6%), full 8-workload benchMs 52.15->51.33ms (-1.6%; Fast -1.5%, Native -1.8%, p95Us -3.0%, compileMs +0.2%), parity 100%. |
| `exocompHttpServeSandboxCli` | dxAxScore, parityPassRate | test/cli.test.ts PASS (dxAxScore=100/100, warmStartupMs=916.9ms, benchP50=0.868ms): verified `exocomp serve --port 0` endpoints GET /health and POST /eval (200 & 422 ForbiddenConstruct), /snapshot, and /resume end-to-end with caps: none. |
| `phase5AotUint8AndFloat32Kernels` | benchMs, parityPassRate | test/phase5-aot.test.ts 6/6 PASS: pure-Verin WASM 1.0 AOT (435B .wasm, byte-identical Safe==Fast) achieves 1,942x speedup over Tier 0 VM on Float32Array reluDotF32(256) (6.855ms->0.003530ms) with 100% V8/VM/LLVM clang -O3 parity on both Uint8Array xorChecksumU8 and Float32Array reluDotF32; zero edits to Tier 0 VM/arena/IR. |
| `exocompEmbeddingSdkAndAgentLoop` | dxAxScore, parityPassRate | test/sdk.test.ts PASS: verified createExocompSandbox() eval, forbidden-construct rejection, direct instantiateWasmAot() with Float64Array linear memory, 2-turn parallel Promise.all runAgent() loop (3 tool calls, 2 EXOC snapshots), and SPEC 5.2 pre-execution UnauthorizedTool denial. |
| `aotMainScriptEntryAndHybridTier1Eval` | benchMs, dxAxScore, parityPassRate | test/phase5-aot.test.ts (Phase 5G, 7/7 PASS), test/sdk.test.ts (5/5 PASS), test/cli.test.ts (17/17 PASS): guard.analyzeMainScript + __exo_main() in WASM & LLVM AOT + sandbox.evalHybrid() + `exocomp eval/run --aot`. Cold end-to-end (compile+instantiate+run, n=15, warmup=3): fibRec(20) 48.644->0.862ms (56.4x speedup), arithLoop(4000) 4.787->3.710ms (1.3x), sound Tier 0 fallback for dynamic scripts & ForbiddenConstruct compile-time rejection preserved. |
| `benchInterleavedProfileAndNativeO2Audit` | benchMs, parityPassRate | Paired n=15 (warmup=3) native audit (.accretive/runs/native-dev-o1.json vs .accretive/runs/native-fast-o2.json): production LLVM Native -O2 cuts 8-workload TS suite 19.01->14.85ms (-21.89%, p=0.00001, CI95 [-5.50,-2.83]ms, p95Us -21.1%, 100% parity) — 1.19x faster than Node.js v22 cold isolated TS (17.70ms). Also guarded experiments/bench.ts CLI entrypoint for clean module imports. |
| `phase5WasmSimdVectorKernelsAndHybridCache` | benchMs, parityPassRate | test/phase5-aot.test.ts (Phase 5E + Phase 5H, 8/8 PASS) & test/sdk.test.ts PASS: 2x-unrolled WASM v128 f64x2 SIMD (667-1032B .wasm, byte-identical Safe==Fast, runtime guard + scalar tail verified at n=-2,0,1,2,3,4,5,5.5,7,15,255,4096) slashes dotF64(4096) 43.25->1.915us (22.6x faster than scalar WASM, 5.39x-6.17x FASTER than Node v22 V8 TurboFan JIT 10.32-14.56us!), sumF64(4096) 1.641us (3.99x faster than V8), dotF32(4096) 1.928us (4.61x faster than V8), and dot(256) 20,518x-23,943x faster than Tier 0 VM! Content-addressed evalHybrid() cache cuts fib(20) 3.136->0.1055ms (29.7x cached speedup, aotCacheHit=true); zero edits to Tier 0 VM/arena/IR. |
| `exocompMcpHybridDtsAndServeDiscovery` | dxAxScore, parityPassRate | test/cli.test.ts PASS (dxAxScore=100/100): verified 6 MCP tools (including exocomp_eval_hybrid Tier 1 + aotCacheHit=true and exocomp_dts) and `exocomp serve` GET / self-describing schema, POST /eval-hybrid, and POST /dts with caps: none; unified shared renderToolsDts helper (-28 duplicate LOC). |
| `phase5WasmSimdSaxpyI32AndMathIntrinsics` | benchMs, parityPassRate | test/phase5-aot.test.ts (Phase 5I, 9/9 PASS): WASM v128 SIMD sumI32(4096)=1.627us (3.33x FASTER than Node v22 V8 JIT 5.413us), saxpy(4096)=2.019us (3.77x FASTER than V8 JIT 7.617us, with verified sound runtime partial-alias fallback), and Math.imul/Math.clz32/Math.sign 100% bit-identical across WASM, LLVM clang -O3, Tier 0 VM & V8 (861B .wasm); also upgraded AOT ToInt32 to exact mod-2^32 i64 trunc+wrap for unsigned 32-bit constants like 0x9E3779B1. |
| `expandedTsCorpus40AndBenchInterleavedAb` | parityPassRate, dxAxScore | test/corpus.test.ts PASS: 40/40 standalone .ts programs 100% 4-way parity (Safe==Fast==Native==V8); new corpus program 38-k-means-1d-cluster.ts caught & led to shipping ECMA-262 TypedArray.prototype.fill(val,start?,end?) across all 3 engines. Added counterbalanced ABBA interleaved mode (`experiments/bench.ts ab`, verified A/A p=0.61 in 4s). |

## Banked (Permanent Core) (21)

| Bet | Metric | Evidence |
|---|---|---|
| `vmHotpathOutlineAndSelfClos` | benchMs, p95EvalUs, compileMs | BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05): benchMs 183.2->94.6ms (-48.3%, 95% CI [-95.7,-81.4]ms, p<0.0001; Fast WASM -49.8%, Native -44.8%), p95EvalUs -70.2%, proxyTraps 104.5->12.4ms (8.4x), compileMs 65.4->54.8s (-16.2%), parity 100%. |
| `exocompCliAndStdio` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/cli.test.ts PASS: dxAxScore 0->100/100 (eval, run, check+static tool manifest, AX hints, content-addressed cache, --stdio NDJSON), parity 100%. |
| `vmSmiFastOpsAndLazyLine` | benchMs, p95EvalUs | BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 1: benchMs 94.6->74.2ms (-21.5%, 95% CI [-27.5,-13.3]ms, p=0.000024; Fast WASM -22.1%, Native -20.4%), p95EvalUs -43.3%, arithLoop -39%, fibRec -22%, compileMs -0.4%, parity 100%. |
| `polymorphicIc4Slot` | benchMs, polyShapes | BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 2A: benchMs 74.2->69.3ms (-6.7%, 95% CI [-6.9,-3.0]ms, p=0.000071; Fast WASM -5.5%, Native -9.2%), polyShapes -21.7%, compileMs -6.0%, parity 100%. |
| `vmSuperinstructionsAndDirectRegs` | benchMs, p95EvalUs | BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 2: benchMs 69.3->59.4ms (-14.3%, 95% CI [-11.1,-8.7]ms, p<0.0001; Fast WASM -14.4%, Native -14.0%), p95EvalUs -19.9%, arithLoop 16.5->10.0ms (-39%), compileMs 53.0s, parity 100%. |
| `phase2TestsAndTsCorpus` | parityPassRate, dxAxScore | BANKED (proven across 7 cycles): test/phase2.test.ts (4-way + ReDoS (a+)+b x35 21.3ms across 3 engines) and test/corpus.test.ts (32/32 standalone .ts files 4-way parity Safe==Fast==Native==V8) PASS 100%; uncovered & fixed 5 spec bugs; benchMs 59.4ms. |
| `vmCmpJmpAndShiftSmiFusion` | benchMs, p95EvalUs | BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 3: benchMs 59.4->57.7ms (-2.9%, 95% CI [-3.02,-0.46]ms, paired p=0.0113; Fast WASM -3.8%, Native -1.0%), arithLoop 10.0->8.4ms (-16.1%), fibRec 12.0->10.7ms (-10.5%), compileMs -1.4%, parity 100%. |
| `phase3AsyncGenAndToolBatch` | parityPassRate, dxAxScore | BANKED (proven across 7 cycles): test/phase3.test.ts 3/3 PASS across Safe WASM, Fast WASM, LLVM Native: async/await, Promises (then/catch/finally/new Promise/all/race/allSettled), bidirectional generators, parallel Promise.all tool batching. Sync bench non-inferior, parity 100%. |
| `phase3BinarySnapshotAndStdioSession` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/phase3.test.ts PASS: bit-identical EXOC v1 binary snapshots across Safe & Fast WASM, 1-bit tamper rejected with SnapshotCorrupted (SHA-256), cross-process --stdio spawn->snapshot->restore->resume completes cleanly, caps: none. |
| `phase5TsGuidedWasmAndLlvmAot` | benchMs, parityPassRate | BANKED (proven across 7 cycles): test/phase5-aot.test.ts PASS: pure-Verin WASM 1.0 AOT emits 507B .wasm (byte-identical Safe==Fast) achieving 550x-926x speedup over Tier 0 VM with 100% V8/VM parity + sound Tier 0 fallback; LLVM IR passes opt -passes=verify & clang -O3 parity. |
| `differentialAstFuzzer200` | parityPassRate | BANKED (proven across 7 cycles): test/fuzz.test.ts 210/210 seeded programs PASS 4-way (Safe == Fast == Native == V8); caught & fixed 2 real IR compiler bugs in src/ir.verin. |
| `exocompAotAndDiffCli` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): exocomp aot (wasm/llvm + --out + WebAssembly.instantiate), exocomp diff (Exocomp vs V8), and --stdio aot op. |
| `parserPrattAndZeroAllocFrontend` | benchMs, p95EvalUs, parityPassRate | BANKED (proven across 7 cycles): deleted 126 net LOC in src/parser.verin (12 recursive precedence functions -> 1 Pratt loop), zero-alloc matchKeyword & internSlice; lexerHeavy -10.4%, compileMs -3.0% (-77KB LLVM IR), parity 100%. |
| `vmColdArmsOutline` | benchMs, compileMs, p95EvalUs, parityPassRate | BANKED (proven across 7 cycles): outlined pushTrapFrame, findProtoAccessor, execHasPropObj, execSuperGet (-547KB LLVM IR); LLVM Native -7.1% (p=0.0035), compileMs -9.4%, parity 100%. |
| `distPackagingCAbiAndTestCache` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/dist.test.ts PASS: self-contained dist/exocomp.wasm (~1MB), dist/libexocomp.a (~3.6MB), dist/exocomp.h + verin_rt.h, C11 FFI host link & 0 ambient OS syscalls. |
| `vmDeepColdOutlinePhase2` | benchMs, compileMs, p95EvalUs, parityPassRate | BANKED (proven across 7 cycles): outlined handleCallbackReturn & execNativeTrampoline (-549 lines, -247KB LLVM IR); benchMs 58.45->55.75ms (-4.6%, p=0.0361), compileMs -5.0%, parity 100%. |
| `exocompReplAndTestCli` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): interactive strict-TS `exocomp repl` and `exocomp test <dir\|file> [--diff] [--json]`. |
| `irCallDstReuseAndLoopHoist` | benchMs, p95EvalUs, parityPassRate | BANKED (proven across 7 cycles): back-to-back A/B n=15 vs Cycle 7: benchMs 56.68->55.17ms (-2.7%, p=0.00124), arithLoop -10.9%, mapSetJson -9.1%, parity 100%. |
| `exocompDoctorAndTraceCli` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp trace` and `exocomp doctor`. |
| `irHashedSetIcDedupAndConstFold` | benchMs, p95EvalUs, parityPassRate | BANKED (proven across 7 cycles): paired n=15 vs Cycle 8: lexerHeavy 10.96->9.59ms (-12.5%, p=0.000020), benchMs 55.17->54.07ms (-2.0%), p95EvalUs -6.6%, parity 100%. |
| `exocompMcpJsonRpcServer` | dxAxScore, parityPassRate | BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp --mcp` JSON-RPC 2.0 server with caps: none. |

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (9)

| Bet | Metric | Evidence |
|---|---|---|
| `simdLexerAndBufCopy` | benchMs, lexerHeavy | FALSIFIED (paired n=15 vs Cycle 2B): benchMs 69.3->71.2ms (+2.7%, p=0.071; Fast WASM +1.5%, Native +5.2%, lexerHeavy +13%). Typical JS tokens have 1-byte space separators and short comments/strings where per-call SIMD helper + CPU-tier dispatch overhead outweighs 16B vector throughput. Reverted; reserve SIMD for >=64B bulk kernels. |
| `zeroAllocArrAndKeywordLex` | benchMs, lexerHeavy | FALSIFIED (paired n=15 vs Bet 3A): benchMs 60.7->61.8ms (+1.8%, p=0.32; Fast WASM +1.5%, Native +2.4%, lexerHeavy +2.8%, proxyTraps +7.0%). Inlining extra branches into vm.execute bloated I-cache and eager O(N^2) IC dedup added compile overhead. Reverted (retained only >=240 IC overflow safety guard). |
| `vmCallDstReuseAndLoopCmpJmp` | benchMs, p95EvalUs, parityPassRate | REVERTED: adding 2 new compare-jump arms + in-place frame-cache mutations to the already-large vm.executeWithTools hit LLVM register-spilling / I-cache cliff (paired n=15: 60.0->63.4ms, +5.8%, p=0.0377; Fast +5.5%, Native +6.4%, compileMs +11.5%; duplicated OP_CALL variant was inconclusive at -3.4%, p=0.0839, compileMs +7.3%). Lesson: shrink/outline vm.executeWithTools before adding hot-loop opcodes. |
| `simdBulkTypedArrayAndStringKernels` | benchMs, parityPassRate | REVERTED: while 4-way functional parity passed 100%, introducing u8x16 SIMD triggered Verin SIMD multiversioning clones + runtime CPUID dispatch and added a branch to arena.matchHandleSlice, regressing paired n=15 benchMs 55.75->58.56ms (+5.0%, p=0.0175; Fast +4.7%, Native +5.8%) and compileMs 52906->57210ms (+8.1%). Lesson: avoid Verin SIMD multiversioning in core VM/arena modules unless bulk workloads dominate. |
| `vmColdOutlinePhase3` | benchMs, compileMs, p95EvalUs, parityPassRate | REVERTED: diminishing returns after Cycles 6-7 outlining — passing 14 frame-stack arrays into unwindException/drainMicrotasks added +134KB LLVM IR and +4.0% compileMs (52906->55016ms) with statistically flat benchMs (paired n=15: 55.75->55.70ms, -0.1%, p=0.9331; Fast +0.3%, Native -1.0%). |
| `irConstHashSkipDeadSelfAndZeroLocalsOnly` | benchMs, p95EvalUs, parityPassRate | REVERTED: while proxyTraps improved -3.6% (8.42->8.12ms), allocating/zeroing a 2KB constBuckets=u32[512] hash table per compile plus adding an extra mod.fnLocalCount load in OP_CALL offset the win (paired n=15 vs Cycle 10: benchMs 52.41->52.48ms, +0.13%, p=0.9228; Fast +0.2%, Native -0.1%, polyShapes +5.4%, lexerHeavy +1.6%). Lesson: linear scan over <100 contiguous constants beats a 2KB hash table per compile. |
| `vmCallClosureFastPathAndColdOutline` | benchMs, compileMs, p95EvalUs, parityPassRate | REVERTED: adding 3 more `var a: arena.Arena` + 15-array outlined call sites inside the main dispatch loop forced Verin to spill/writeback the 100-field Arena struct across call boundaries, regressing paired n=15 benchMs 52.41->63.79ms (+21.7%, p=0.000011; Fast +21.7%, Native +21.7%) and compileMs 56705->70686ms (+24.7%). Lesson: NEVER add new `var Arena` + multi-array outlined call sites inside vm.executeWithTools. |
| `irDeadSelfSkipUpvalSmiAndCompactArena` | benchMs, p95EvalUs, parityPassRate | REVERTED: initial Arena cap=128 caused an extra internBuckets rehash on mapSetJson (5.90->7.68ms), and even pure IR/Scope back-to-back A/B (n=15, warmup=3) regressed vs Cycle 10 main (50.67->54.90ms, +8.34%, p=0.000097; Fast +6.8%, Native +11.6%, compileMs +5.2%). Reverted cleanly to keep Cycle 10's 50.67ms record intact. |
| `zeroAllocBuiltinLookupsAndSinglePassJson` | benchMs, p95EvalUs, parityPassRate | REVERTED: while proxyTraps improved -5.7% (8.90->8.39ms) and compileMs dropped -5.0%..-6.2%, passing `sb: any` into per-byte appendJsonEscapedByte and cross-unit Arena.strEqLit value-copies made overall back-to-back A/B n=15 slightly slower/inconclusive (53.59->54.05ms +0.9% p=0.53; refined 53.86->54.78ms +1.7% p=0.32). Reverted cleanly. |
