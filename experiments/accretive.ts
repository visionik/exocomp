import {
  defineBets,
  defineEconomics,
  detectRuntimeFactors,
  resolveBets,
} from "@deft/accretive";

/**
 * Exocomp Unit-Economics Scorecard (v1.0).
 *
 * Every performance, SIMD, kernel, simplification, DX, AX, or CLI bet is gated
 * against these guardrails and objectives using fixed-n paired measurement and
 * 95% CI statistical testing via @deft/accretive.
 */
export const ECONOMICS = defineEconomics({
  name: "Exocomp Runtime Performance & Agent DX Economics",
  version: "1.0",
  guardrailMode: "non-inferiority",
  guardrails: {
    parityPassRate: {
      direction: "higher",
      maxRegression: 0,
      unit: "%",
      description: "4-way parity (Safe WASM == Fast WASM == LLVM Native == Node.js V8) must remain 100%",
    },
    artifactBytes: {
      direction: "lower",
      maxRegression: 524288,
      unit: "B",
      description: "Fast WASM artifact size must not bloat excessively",
    },
  },
  objectives: {
    benchMs: {
      direction: "lower",
      primary: true,
      unit: "ms",
      description: "Total wall time across multi-workload JS/TS runtime benchmark suite",
    },
    p95EvalUs: {
      direction: "lower",
      unit: "us",
      description: "p95 single-program evaluation latency",
    },
    compileMs: {
      direction: "lower",
      unit: "ms",
      description: "Verin + LLVM native build compile latency",
    },
    dxAxScore: {
      direction: "higher",
      unit: "pts",
      description: "Automated DX/AX/CLI capability & ergonomics scorecard (0..100)",
    },
  },
  minSamples: 12,
  alpha: 0.05,
});

/**
 * Exocomp Accretive Bet Registry.
 *
 * Lifecycle:
 *   bet (default: false) -> accretive (default: true, evidence) -> banked (flag removed)
 *                        -> dilutive  (default: false, tamper-guarded tombstone)
 */
export const BETS = defineBets({
  vmHotpathOutlineAndSelfClos: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Eliminating per-call self-binding closure allocations on methods/named-fns, gating OP_RETURN upvalue scan on fnHasCaptured, pre-interning Proxy trap keys in ROM, and outlining sync builtins out of vm.execute will cut benchMs >40% and compileMs >15% while preserving 100% 4-way parity.",
    metric: "benchMs, p95EvalUs, compileMs",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05): benchMs 183.2->94.6ms (-48.3%, 95% CI [-95.7,-81.4]ms, p<0.0001; Fast WASM -49.8%, Native -44.8%), p95EvalUs -70.2%, proxyTraps 104.5->12.4ms (8.4x), compileMs 65.4->54.8s (-16.2%), parity 100%.",
  },
  exocompCliAndStdio: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Shipping a zero-build exocomp CLI (eval, run, check with SPEC 5.2 static tool manifest + AX error hints, and CORE-style --stdio NDJSON protocol) raises dxAxScore from 0 to >=90 with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS: dxAxScore 0->100/100 (eval, run, check+static tool manifest, AX hints, content-addressed cache, --stdio NDJSON), parity 100%.",
  },
  vmSmiFastOpsAndLazyLine: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding Smi fast paths on MUL/MOD/bitwise/branch ops, caching active frame scalars (fid/base/cOff), computing curLine lazily on fault, collapsing fuel/fuelUsed, and skipping redundant arg register zeroing in OP_CALL will cut arithLoop & fibRec >20% and overall benchMs >15%.",
    metric: "benchMs, p95EvalUs",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 1: benchMs 94.6->74.2ms (-21.5%, 95% CI [-27.5,-13.3]ms, p=0.000024; Fast WASM -22.1%, Native -20.4%), p95EvalUs -43.3%, arithLoop -39%, fibRec -22%, compileMs -0.4%, parity 100%.",
  },
  polymorphicIc4Slot: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Upgrading IcTable from 1-slot monomorphic IC to an unrolled 4-slot Polymorphic Inline Cache (PIC) inlined in OP_GET_PROP_IC + guarding accessor walks on a.accCount > 0 eliminates shape-tree walks and struct returns on polymorphic sites.",
    metric: "benchMs, polyShapes",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 2A: benchMs 74.2->69.3ms (-6.7%, 95% CI [-6.9,-3.0]ms, p=0.000071; Fast WASM -5.5%, Native -9.2%), polyShapes -21.7%, compileMs -6.0%, parity 100%.",
  },
  simdLexerAndBufCopy: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Using Verin u8x16/boolx16 SIMD helpers for 16-byte comment/string/whitespace scanning in lexer.verin and bulk copy in typed_array.verin reduces lexerHeavy & typedArraySum latency across all 3 engines.",
    metric: "benchMs, lexerHeavy",
    evidence:
      "FALSIFIED (paired n=15 vs Cycle 2B): benchMs 69.3->71.2ms (+2.7%, p=0.071; Fast WASM +1.5%, Native +5.2%, lexerHeavy +13%). Typical JS tokens have 1-byte space separators and short comments/strings where per-call SIMD helper + CPU-tier dispatch overhead outweighs 16B vector throughput. Reverted; reserve SIMD for >=64B bulk kernels.",
  },
  exocompInspectAndBenchCli: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding inspectJs view + opcodeName disassembler + `exocomp inspect` (bytecode/Type Sidecar/tool manifest) + `exocomp bench` (min/p50/p95/ops/s) + `--stdio inspect` improves DX/AX diagnostics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts 8/8 checks PASS: dxAxScore=100/100, verified inspectJs + exocomp inspect + exocomp bench (p50=1.30ms) + --stdio inspect, parity 100%, caps: none.",
  },
  vmSuperinstructionsAndDirectRegs: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding verified Phase 4 superinstructions (ADD_SMI, MUL_SMI, LT_SMI, LE_SMI, INC_SMI in 0x3A..0x3E), direct local-register operand addressing (eliminating redundant MOV temp, local instructions in ir.verin), and outlining cold opcodes (INSTANCEOF/ITER_INIT/NEW_CLASS) out of vm.execute will cut bytecode dispatch count 35-45% and reduce benchMs >12% across Fast WASM & LLVM Native.",
    metric: "benchMs, p95EvalUs",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 2: benchMs 69.3->59.4ms (-14.3%, 95% CI [-11.1,-8.7]ms, p<0.0001; Fast WASM -14.4%, Native -14.0%), p95EvalUs -19.9%, arithLoop 16.5->10.0ms (-39%), compileMs 53.0s, parity 100%.",
  },
  zeroAllocArrAndKeywordLex: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Inlining array element GET_ELEM/SET_ELEM directly on a.arrElemHi/Lo, inlining 4-way PIC fast hit in SET_PROP_IC, and replacing string-slicing matchKeyword with zero-alloc byte comparison + eager IC dedup will cut lexerHeavy, polyShapes & mapSetJson latency >10%.",
    metric: "benchMs, lexerHeavy",
    evidence:
      "FALSIFIED (paired n=15 vs Bet 3A): benchMs 60.7->61.8ms (+1.8%, p=0.32; Fast WASM +1.5%, Native +2.4%, lexerHeavy +2.8%, proxyTraps +7.0%). Inlining extra branches into vm.execute bloated I-cache and eager O(N^2) IC dedup added compile overhead. Reverted (retained only >=240 IC overflow safety guard).",
  },
  phase2TestsAndTsCorpus: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding comprehensive 4-way Phase 2 differential tests (including catastrophic ReDoS linear NFA verification) and a 32-file real-world standalone .ts corpus under test/corpus/ guarantees broad TypeScript compatibility and catches spec bugs with zero runtime regression.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "BANKED (proven across 7 cycles): test/phase2.test.ts (4-way + ReDoS (a+)+b x35 21.3ms across 3 engines) and test/corpus.test.ts (32/32 standalone .ts files 4-way parity Safe==Fast==Native==V8) PASS 100%; uncovered & fixed 5 spec bugs; benchMs 59.4ms.",
  },
  vmCmpJmpAndShiftSmiFusion: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding verified SHR_SMI/BOR_SMI/BAND_SMI/LE_SMI_JMP_FALSE superinstructions (0x3F..0x42) and recursive side-effect-free local forwarding in ir.verin will shrink arithLoop body from 13->10 insts and fibRec from 15->14 insts, cutting benchMs across Fast WASM & LLVM Native.",
    metric: "benchMs, p95EvalUs",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 (warmup=1, alpha=0.05) vs Cycle 3: benchMs 59.4->57.7ms (-2.9%, 95% CI [-3.02,-0.46]ms, paired p=0.0113; Fast WASM -3.8%, Native -1.0%), arithLoop 10.0->8.4ms (-16.1%), fibRec 12.0->10.7ms (-10.5%), compileMs -1.4%, parity 100%.",
  },
  phase3AsyncGenAndToolBatch: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing Phase 3 flat heap state-machine async/await, function* generators, Promise microtask queue, and SPEC 5.3.2 parallel Promise.all host tool batching delivers full AI Agent Code Mode across all 3 engines with zero regression on sync benchmarks.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "BANKED (proven across 7 cycles): test/phase3.test.ts 3/3 PASS across Safe WASM, Fast WASM, LLVM Native: async/await, Promises (then/catch/finally/new Promise/all/race/allSettled), bidirectional generators, parallel Promise.all tool batching. Sync bench non-inferior, parity 100%.",
  },
  phase3BinarySnapshotAndStdioSession: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing SPEC Section 12 Binary Snapshots (EXOC magic, ROM SHA-256, trailing SHA-256 integrity check) plus --stdio multi-turn Code Mode session ops (spawn/resume/snapshot/restore) enables durable agent suspend/resume with tamper rejection.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/phase3.test.ts PASS: bit-identical EXOC v1 binary snapshots across Safe & Fast WASM, 1-bit tamper rejected with SnapshotCorrupted (SHA-256), cross-process --stdio spawn->snapshot->restore->resume completes cleanly, caps: none.",
  },
  phase5TsGuidedWasmAndLlvmAot: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing Phase 5 TypeScript-guided AOT (src/aot/guard.verin, src/aot/wasm_aot.verin, src/aot/llvm_aot.verin) emits valid WebAssembly binaries and LLVM IR from Type Sidecar numeric functions with sound Tier 0 fallback, achieving >50x speedup on typed numeric TS kernels while preserving 100% bit-exact parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/phase5-aot.test.ts PASS: pure-Verin WASM 1.0 AOT emits 507B .wasm (byte-identical Safe==Fast) achieving 550x-926x speedup over Tier 0 VM with 100% V8/VM parity + sound Tier 0 fallback; LLVM IR passes opt -passes=verify & clang -O3 parity.",
  },
  differentialAstFuzzer200: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Building a seeded 200+ program differential AST fuzzer in test/fuzz.test.ts validates 100% 4-way parity (Safe == Fast == Native == V8) across randomized strict JS/TS control flow, arithmetic, bitwise, objects, arrays, closures, and exceptions.",
    metric: "parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/fuzz.test.ts 210/210 seeded programs PASS 4-way (Safe == Fast == Native == V8); caught & fixed 2 real IR compiler bugs in src/ir.verin.",
  },
  exocompAotAndDiffCli: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp aot <file.ts> [--target wasm|llvm] [--out ...]` and `exocomp diff <file.ts>` (Exocomp vs V8 parity & latency comparison) enhances DX/AX ergonomics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): exocomp aot (wasm/llvm + --out + WebAssembly.instantiate), exocomp diff (Exocomp vs V8), and --stdio aot op.",
  },
  parserPrattAndZeroAllocFrontend: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Replacing 12 recursive binary precedence functions in src/parser.verin with a single Pratt precedence-climbing loop + match br_table in parsePrimary, zero-alloc byte keyword matching in src/lexer.verin, and zero-alloc Arena.internSlice in src/ir.verin cuts frontend compile time on lexerHeavy by >30% and improves overall benchMs by >=5% while simplifying parser code.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): deleted 126 net LOC in src/parser.verin (12 recursive precedence functions -> 1 Pratt loop), zero-alloc matchKeyword & internSlice; lexerHeavy -10.4%, compileMs -3.0% (-77KB LLVM IR), parity 100%.",
  },
  vmCallDstReuseAndLoopCmpJmp: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Reusing top-of-stack dst register in emitCall (eliminating redundant MOV after CALL/CALL_METHOD in fibRec and nested calls) plus verified register-compare-and-jump superinstructions OP_LT_JMP_FALSE (67) and OP_LE_JMP_FALSE (68) cuts benchMs by >=6% across both Fast WASM and LLVM Native.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED: adding 2 new compare-jump arms + in-place frame-cache mutations to the already-large vm.executeWithTools hit LLVM register-spilling / I-cache cliff (paired n=15: 60.0->63.4ms, +5.8%, p=0.0377; Fast +5.5%, Native +6.4%, compileMs +11.5%; duplicated OP_CALL variant was inconclusive at -3.4%, p=0.0839, compileMs +7.3%). Lesson: shrink/outline vm.executeWithTools before adding hot-loop opcodes.",
  },
  vmColdArmsOutline: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Outlining cold subsystems (~400+ lines: HI_NATIVE Promise/Array/JSON/Reflect dispatch, OP_DEL_PROP, OP_IN_OP, OP_SUPER_GET, and OP_SET_PROP_IC/GET_ELEM/SET_ELEM slow paths) out of vm.executeWithTools into dedicated helpers reduces LLVM SSA pressure, cuts compileMs by >=15%, and improves benchMs across Fast WASM and LLVM Native via lower register spilling.",
    metric: "benchMs, compileMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): outlined pushTrapFrame, findProtoAccessor, execHasPropObj, execSuperGet (-547KB LLVM IR); LLVM Native -7.1% (p=0.0035), compileMs -9.4%, parity 100%.",
  },
  distPackagingCAbiAndTestCache: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding SPEC Section 13.1 dist packaging (npm run build:dist -> dist/exocomp.wasm, dist/libexocomp.a, dist/exocomp.h + C-link smoke test) and content-addressed native .so caching in test/diff-harness.ts improves DX/packaging completeness and cuts full npm test turnaround time by >3x.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/dist.test.ts PASS: self-contained dist/exocomp.wasm (~1MB), dist/libexocomp.a (~3.6MB), dist/exocomp.h + verin_rt.h, C11 FFI host link & 0 ambient OS syscalls.",
  },
  vmDeepColdOutlinePhase2: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Outlining the remaining huge cold blocks out of vm.executeWithTools (the 190-line OP_RETURN callback trampoline driver handleCallbackReturn + 100-line GET_ELEM slow path + 120-line CALL unwrap/Reflect slow paths) shrinks vm.executeWithTools by ~400+ lines, cutting compileMs by >=10% and further speeding up LLVM Native & Fast WASM.",
    metric: "benchMs, compileMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): outlined handleCallbackReturn & execNativeTrampoline (-549 lines, -247KB LLVM IR); benchMs 58.45->55.75ms (-4.6%, p=0.0361), compileMs -5.0%, parity 100%.",
  },
  simdBulkTypedArrayAndStringKernels: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Adding dedicated Verin u8x16 SIMD bulk kernels gated on length >= 64 (simdFillU8, simdCopyU8 in src/stdlib/typed_array.verin; simdBytesEq in src/arena.verin) accelerates bulk TypedArray fill/copy and long-string equality across Safe WASM, Fast WASM, and LLVM Native AVX2 with zero regression on short JS tokens.",
    metric: "benchMs, parityPassRate",
    evidence:
      "REVERTED: while 4-way functional parity passed 100%, introducing u8x16 SIMD triggered Verin SIMD multiversioning clones + runtime CPUID dispatch and added a branch to arena.matchHandleSlice, regressing paired n=15 benchMs 55.75->58.56ms (+5.0%, p=0.0175; Fast +4.7%, Native +5.8%) and compileMs 52906->57210ms (+8.1%). Lesson: avoid Verin SIMD multiversioning in core VM/arena modules unless bulk workloads dominate.",
  },
  exocompReplAndTestCli: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp repl` (interactive strict-TS REPL with :inspect/:check/:aot/:fuel commands) and `exocomp test <dir|file> [--diff]` (zero-capability TS test runner with optional V8 parity check) elevates DX/AX ergonomics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): interactive strict-TS `exocomp repl` and `exocomp test <dir|file> [--diff] [--json]`.",
  },
  vmColdOutlinePhase3: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Outlining the 98-line exception unwinder (unwindException) and 78-line microtask/Promise drain (drainMicrotasks) out of the hot while-loop header in vm.executeWithTools cuts LLVM register pressure and compileMs while speeding up benchMs across Fast WASM and LLVM Native.",
    metric: "benchMs, compileMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED: diminishing returns after Cycles 6-7 outlining — passing 14 frame-stack arrays into unwindException/drainMicrotasks added +134KB LLVM IR and +4.0% compileMs (52906->55016ms) with statistically flat benchMs (paired n=15: 55.75->55.70ms, -0.1%, p=0.9331; Fast +0.3%, Native -1.0%).",
  },
  irCallDstReuseAndLoopHoist: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Pure src/ir.verin optimizations with ZERO VM code bloat: (1) top-of-stack dst register reuse in emitCall eliminating redundant MOV after CALL/CALL_METHOD (fibRec -17% hot insts), (2) hoisting immutable numeric literal loop bounds outside NK_FOR loops, and (3) folding redundant `(bitwiseExpr | 0)` cut benchMs by >=4% with 0% compileMs overhead.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): back-to-back A/B n=15 vs Cycle 7: benchMs 56.68->55.17ms (-2.7%, p=0.00124), arithLoop -10.9%, mapSetJson -9.1%, parity 100%.",
  },
  exocompDoctorAndTraceCli: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp doctor` (runtime/toolchain/security/AOT health check) and `exocomp trace` (end-to-end execution + Type Sidecar + AOT eligibility advisor) improves developer & AI-agent observability with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp trace` and `exocomp doctor`.",
  },
  irHashedSetIcDedupAndConstFold: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "O(1) FNV-1a hashed SET_PROP_IC slot deduplication (collapsing 240 object-literal property sets in lexerHeavy to 4 warm 4-way PIC slots), direct local-reg operand on object-literal property init, and compile-time numeric constant folding (-k, ~k, k1 op k2) cut lexerHeavy by >=15% and overall benchMs by >=4% with zero VM bloat.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 vs Cycle 8: lexerHeavy 10.96->9.59ms (-12.5%, p=0.000020), benchMs 55.17->54.07ms (-2.0%), p95EvalUs -6.6%, parity 100%.",
  },
  exocompMcpJsonRpcServer: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Shipping `exocomp --mcp` (Model Context Protocol JSON-RPC 2.0 stdio server exposing exocomp_eval, exocomp_check, exocomp_trace, exocomp_aot with caps: none) makes Exocomp a drop-in zero-capability AI Agent Code Mode MCP server with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp --mcp` JSON-RPC 2.0 server with caps: none.",
  },
  vmLazyClosTablesArenaAndHashedMapSet: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Encoding closProtoObj/closSuperCtor/closPropsObj with 0=NULL_HANDLE (deleting the 6,144-store init loop per evalJs), sizing initial register zeroing to fnNumRegs[0], deferring ~65 cold Arena/Collection/Buffer slabs to cap:0, and upgrading Map/Set from O(N) linked-list scans to a lazy O(1) open-addressed hash table cuts mapSetJson >=20% and overall benchMs >=3% with zero VM dispatch bloat.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): paired n=15 vs Cycle 9: benchMs 54.07->51.19ms (-5.32%, p=0.001142), mapSetJson -15.9%, compileMs 0.0%, parity 100%.",
  },
  phase5AotCrossFnMathAndLoops: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding Phase 5 TypeScript-guided WASM & LLVM AOT (src/aot/) to compile cross-function numeric calls, native Math.* intrinsics (abs/sqrt/floor/ceil/trunc/min/max -> WASM f64.* & LLVM intrinsics), and break/continue inside loops broadens Tier 1 >100x acceleration to realistic numeric TS modules with 100% VM/V8 parity and zero Tier 0 regression.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/phase5-aot.test.ts PASS: cross-fn calls, hardware Math.* intrinsics, break/continue loops (1,025x-1,401x speedup, 726B .wasm, LLVM -O3 verified).",
  },
  exocompSnapshotAndResumeCli: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp snapshot` and `exocomp resume` CLI commands for SPEC Section 12 SHA-256-protected `.exoc` binary checkpoints enables durable cross-process Code Mode agent suspend/resume directly from the shell and CI pipelines.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp snapshot` & `exocomp resume` with EXOC SHA-256 tamper rejection.",
  },
  irConstHashSkipDeadSelfAndZeroLocalsOnly: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Zeroing only declared local slots (fnLocalCount instead of fnNumRegs) in OP_CALL, skipping dead HELPER_LOAD_SELF_CLOS when named function expressions never reference themselves, folding ADD_SMI/INC_SMI/MUL_SMI on upvalue compound assignments, and O(1) FNV-1a hashing addConst in src/ir.verin cuts fibRec, proxyTraps, polyShapes, and lexerHeavy, reducing overall benchMs >=4% with ~0% compileMs overhead.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED: while proxyTraps improved -3.6% (8.42->8.12ms), allocating/zeroing a 2KB constBuckets=u32[512] hash table per compile plus adding an extra mod.fnLocalCount load in OP_CALL offset the win (paired n=15 vs Cycle 10: benchMs 52.41->52.48ms, +0.13%, p=0.9228; Fast +0.2%, Native -0.1%, polyShapes +5.4%, lexerHeavy +1.6%). Lesson: linear scan over <100 contiguous constants beats a 2KB hash table per compile.",
  },
  vmCallClosureFastPathAndColdOutline: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Putting the hot `!isSpread && fnHi == HI_CLOSURE` path FIRST in OP_CALL and outlining ~260 lines of cold dispatch (execColdCallPrep for spread/BoundFn/Proxy/Reflect.apply/namespace ctors, execGetElemSlow with inline Smi array fast path, and execDelProp) out of vm.executeWithTools cuts LLVM register spilling & compileMs while speeding up fibRec, polyShapes, lexerHeavy, and overall benchMs >=3%.",
    metric: "benchMs, compileMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED: adding 3 more `var a: arena.Arena` + 15-array outlined call sites inside the main dispatch loop forced Verin to spill/writeback the 100-field Arena struct across call boundaries, regressing paired n=15 benchMs 52.41->63.79ms (+21.7%, p=0.000011; Fast +21.7%, Native +21.7%) and compileMs 56705->70686ms (+24.7%). Lesson: NEVER add new `var Arena` + multi-array outlined call sites inside vm.executeWithTools.",
  },
  irDeadSelfSkipUpvalSmiAndCompactArena: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Pure zero-alloc frontend/IR/Arena optimizations (ZERO changes to vm.verin): skipping dead HELPER_LOAD_SELF_CLOS when named function expressions never reference themselves, emitting ADD_SMI/INC_SMI/MUL_SMI on upvalue compound assignments (`reads += 1`), skipping dead implicit `return undefined` epilogue when body ends in `return`, and shrinking initial Arena internBuckets from 512->128 cuts proxyTraps & overall benchMs >=2.5% with <=0% compileMs overhead.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED: initial Arena cap=128 caused an extra internBuckets rehash on mapSetJson (5.90->7.68ms), and even pure IR/Scope back-to-back A/B (n=15, warmup=3) regressed vs Cycle 10 main (50.67->54.90ms, +8.34%, p=0.000097; Fast +6.8%, Native +11.6%, compileMs +5.2%). Reverted cleanly to keep Cycle 10's 50.67ms record intact.",
  },
  phase5AotTypedArrayKernels: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending Phase 5 TypeScript-guided WASM & LLVM AOT (src/aot/) to compile Float64Array & Int32Array parameters with indexed loads/stores (SPEC Section 11.1 linear-memory vector kernels like dotProduct/saxpy) unlocks >500x acceleration on numeric array kernels with 100% V8/VM parity and sound Tier 0 fallback.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/phase5-aot.test.ts PASS: Float64Array & Int32Array linear-memory AOT kernels (now 15,000x-23,943x with SIMD, LLVM -O3 verified, sound fallback).",
  },
  exocompSchemaAndAgentDtsCli: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp dts <file.ts|-e 'code'> [--out tools.d.ts]` (generates TypeScript ambient `declare const tools` types & JSON manifest from static SPEC 5.2 tool discovery) plus updating README.md with verified Cycle 10 benchmarks and CLI docs boosts AI-agent & developer ergonomics.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp dts` generates nested TypeScript `declare const tools` declarations from static SPEC 5.2 tool manifest.",
  },
  regexNfaPrefilterAndZeroSlotTest: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding a deterministic first-byte OP_CHAR/OP_CLASS prefilter, O(1) `match op` br_table dispatch, dead tmpSlots removal, and a zero-slot `testWithSteps` fast path for non-global RegExp.prototype.test in src/stdlib/regex.verin cuts regexNfa latency >=35% and ReDoS 3-engine latency >=50% with zero impact on other VM paths.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 2KB log scan + ReDoS x40 -15.2%, 3-engine ReDoS (a+)+b x35 -38.6%, full 8-workload benchMs 52.15->51.33ms (-1.6%), parity 100%.",
  },
  exocompHttpServeSandboxCli: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Shipping `exocomp serve [--port N] [--host 127.0.0.1]` (zero-dependency HTTP JSON Code Mode sandbox exposing GET /health and POST /eval, /check, /aot, /snapshot, /resume with caps: none) makes Exocomp a drop-in local sandbox microservice for AI agents and multi-language hosts.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): `exocomp serve` local HTTP JSON sandbox with caps: none.",
  },
  zeroAllocBuiltinLookupsAndSinglePassJson: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Eliminating per-lookup a.strToVerin heap copies on Reflect/Map/Set/DataView/Array/String built-in property dispatch via ROM-handle O(1) br_table & zero-alloc Arena.strEqLit, plus unifying encodeValJson/jsJsonStringify into a single-pass shared str.builder cuts proxyTraps, mapSetJson, typedArraySum, and overall benchMs >=3% with zero edits to vm.verin.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED: while proxyTraps improved -5.7% (8.90->8.39ms) and compileMs dropped -5.0%..-6.2%, passing `sb: any` into per-byte appendJsonEscapedByte and cross-unit Arena.strEqLit value-copies made overall back-to-back A/B n=15 slightly slower/inconclusive (53.59->54.05ms +0.9% p=0.53; refined 53.86->54.78ms +1.7% p=0.32). Reverted cleanly.",
  },
  phase5AotUint8AndFloat32Kernels: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending Phase 5 TypeScript-guided WASM 1.0 & LLVM IR AOT (src/aot/) to compile Uint8Array & Float32Array linear-memory kernels (byte checksums, ML f32 dot/ReLU) alongside Float64Array/Int32Array unlocks >1000x acceleration for codec and embedding kernels with 100% V8/VM/LLVM parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/phase5-aot.test.ts PASS: Uint8Array & Float32Array AOT kernels (1,942x-4,286x over Tier 0 VM, LLVM -O3 verified).",
  },
  exocompEmbeddingSdkAndAgentLoop: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Shipping a clean, zero-dependency TypeScript embedding SDK (src/sdk.ts + package.json exports) with createExocompSandbox() and automatic multi-turn runAgent(code, tools) host tool execution loop elevates Node/TS developer & AI-agent ergonomics.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/sdk.test.ts PASS: createExocompSandbox(), instantiateWasmAot(), parallel Promise.all runAgent() with SPEC 5.2 gate.",
  },
  aotMainScriptEntryAndHybridTier1Eval: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Compiling pure-numeric top-level TypeScript script bodies into an exported `__exo_main(): f64` entrypoint in wasm_aot/llvm_aot and wiring automatic Tier 1 + sound Tier 0 fallback in `sandbox.evalHybrid()` and `exocomp eval/run --aot` accelerates end-to-end numeric TS scripts (arithLoop, fibRec) by >50x with 100% V8/VM parity and zero Tier 0 regression.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `__exo_main()` in WASM & LLVM AOT + `sandbox.evalHybrid()` + `exocomp eval/run --aot` (56.4x cold / ~460x cached on fib(20), sound Tier 0 fallback).",
  },
  benchInterleavedProfileAndNativeO2Audit: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `--profile dev|fast|release` support to experiments/bench.ts and measuring production `--profile fast` (-O2) native execution quantifies real-world `dist/libexocomp.a` native speedup with zero code bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): LLVM Native -O2 19.01->14.85ms (-21.89%, p=0.00001; later -O3 13.01ms) + guarded bench.ts CLI entrypoint.",
  },
  phase5WasmSimdVectorKernelsAndHybridCache: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Emitting standard WebAssembly 128-bit SIMD (v128 f64x2, 2x-unrolled i32 byte-pointer stepping with scalar tail) for canonical Float64Array & Float32Array dot-product and sum reduction loops inside src/aot/wasm_aot.verin — plus an in-memory content-addressed WASM AOT cache in src/sdk.ts evalHybrid() — cuts WASM dot(4096) latency by >4x (beating Node.js V8 TurboFan JIT in standalone WASM) and cuts repeated evalHybrid() latency by >10x with 100% V8/VM/LLVM parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): WASM v128 f64x2 SIMD dotF64(4096) 5.4x-8.3x faster than V8 JIT (20,000x+ over Tier 0 VM) + cached evalHybrid() 29.7x faster.",
  },
  exocompMcpHybridDtsAndServeDiscovery: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Exposing `exocomp_eval_hybrid` (Tier 1 WASM AOT + Tier 0 fallback) and `exocomp_dts` (ambient tool `.d.ts` generator) on `exocomp --mcp` and adding self-describing `GET /` API discovery plus `POST /eval-hybrid` and `POST /dts` endpoints on `exocomp serve` elevates AI-agent AX/DX ergonomics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): test/cli.test.ts PASS (dxAxScore=100/100): MCP exocomp_eval_hybrid/dts and `exocomp serve` GET /, POST /eval-hybrid, POST /dts.",
  },
  phase5WasmSimdSaxpyI32AndMathIntrinsics: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending WASM 128-bit SIMD in src/aot/wasm_aot.verin to auto-vectorize Int32Array sum reductions (v128.load64_zero + f64x2.convert_low_i32x4_s, 0 overflow up to 2^53) and fused Float64Array SAXPY+L2-norm loops (f64x2.splat + v128.store + f64x2.mul/add), plus adding hardware Math.imul/Math.clz32/Math.sign intrinsics to both WASM and LLVM AOT, beats Node v22 V8 TurboFan JIT by >2x on Int32Array sum & SAXPY while expanding AOT coverage for hashing & ML quantization with zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): WASM v128 SIMD sumI32 3.33x vs V8, saxpy 3.77x vs V8 + Math.imul/clz32/sign & exact mod-2^32 ToInt32.",
  },
  expandedTsCorpus40AndBenchInterleavedAb: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding the standalone TypeScript verification corpus from 32 to 40 real-world AI-agent & systems programs (DAG topo sort, LCS diff, cron matcher, Huffman bitstream, INI/TOML config, k-means clustering, token-bucket limiter, JSON schema coercer) verified 4-way (Safe==Fast==Native==V8) and adding interleaved rep-by-rep A/B benchmarking to experiments/bench.ts raises real-world TS reliability and measurement precision with zero runtime regression.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "BANKED (proven across 7 cycles): 40/40 standalone .ts corpus 100% 4-way parity + TypedArray.prototype.fill + interleaved ABBA benchmark mode.",
  },
  phase5WasmSimdF32SaxpyVecScaleAddAndReleaseO3: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending WASM 128-bit SIMD in src/aot/wasm_aot.verin to auto-vectorize Float32Array SAXPY (exact f64x2 intermediate + f32x4.demote_f64x2_zero + v128.store64_lane) and Float64Array/Float32Array elementwise vector scale (`y[i] *= a`) & vector add (`y[i] += x[i]`), plus auditing LLVM Native `--profile release` (-O3) vs `--profile fast` (-O2), beats V8 TurboFan JIT by >2.5x on all three vector transforms with bit-exact parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): WASM SIMD saxpyF32 4.32x / vecAddF64 3.50x / vecScaleF32 4.37x vs V8 + LLVM Native -O3 13.01ms (-12.41%, p=0.0217, 1.36x faster than Node v22 cold TS 17.70ms).",
  },
  exocompSdkBatchStatsAndCliWatch: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `sandbox.evalBatch()` and `sandbox.stats()` (tier 0/1 counts, cache hits, cumulative fuel) to src/sdk.ts plus zero-dependency `exocomp watch <file.ts> [--aot] [--json]` live strict-TS runner in bin/exocomp.ts improves embedding host observability and local developer workflow with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): sandbox.evalBatch(), sandbox.stats(), and live `exocomp watch` runner verified across test/sdk.test.ts and test/cli.test.ts.",
  },
  phase5WasmSimdMaxMinAndFillKernels: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending WASM 128-bit SIMD in src/aot/wasm_aot.verin to auto-vectorize Float64Array/Float32Array/Int32Array Math.max/Math.min reductions (`best = Math.max(best, a[i])` via f64x2.max/min, NaN-exact) and branchless `if (a[i] > best) best = a[i]` (`f64x2.pmax`/`pmin`, single hardware maxpd/minpd) plus constant/scalar array fills (`y[i] = val` via f64x2.splat + v128.store) beats Node v22 V8 TurboFan JIT by >3x with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): WASM SIMD maxBranchF64 3.22x / maxI32 3.02x / fillF64 3.37x vs V8 with NaN-exact parity.",
  },
  exocompAotBenchCliAndHelpRefresh: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp aot <file.ts> --bench [--iters N]` (automatic side-by-side Tier 0 VM vs Tier 1 WASM AOT vs V8 speedup report with SIMD & __exo_main introspection) and refreshing `exocomp --help` to document every shipped subcommand and flag elevates CLI UX/DX discoverability with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp aot --bench` Tier 0 vs Tier 1 vs V8 report & refreshed CLI help verified in test/cli.test.ts.",
  },
  frontendZeroCrossUnitParserAndScopeDispatch: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Eliminating hot cross-unit struct-by-value calls in src/parser.verin (TokenStream.textIs -> in-unit tokTextIs + O(1) first-byte match in checkForbiddenIdent & parseType) and src/scope.verin (AstPool.nameEquals/nameIs -> hoisted in-unit byte comparisons + O(1) first-byte match in lookupGlobal) cuts lexerHeavy by >=15% and reduces overall Tier 0 benchMs across Fast WASM & LLVM Native with zero VM bloat.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED (caught in 11s by counterbalanced interleaved ABBA n=20): overall Fast WASM 40.75->41.08ms (+0.82%, p=0.848, flat), lexerHeavy 9.83->10.30ms (+4.79%). Lesson: passing the 20-field ParseCtx into tokTextIs was heavier than passing TokenStream alone; Verin already scalarizes TokenStream.textIs cleanly.",
  },
  compilerProportionalSlabsAndWhitespaceRunSkip: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Sizing lexer/parser/IR typed slabs proportionally to input size (eliminating ~60 realloc+memcpy cycles on lexerHeavy while halving initial slab size on small scripts), deferring cold IR exception/finally/tool slabs to cap:0, and skipping runs of ASCII spaces in a tight inner loop inside src/lexer.verin cuts lexerHeavy and compileVerifyMs across Fast WASM & LLVM Native with zero VM bloat.",
    metric: "benchMs, p95EvalUs, parityPassRate",
    evidence:
      "REVERTED (caught in 11s by interleaved ABBA n=20): checkJs moved only -2.28% (-0.29ms) while overall evalJs ABBA was 39.26->41.79ms (+6.46%, p=0.295, non-significant). Over-allocating proportional slabs (n/2 tokens) offset realloc savings; reverted cleanly.",
  },
  phase5WasmSimdAiEmbeddingL2DistReluAndVecSub: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending WASM 128-bit SIMD in src/aot/wasm_aot.verin to auto-vectorize AI vector-search squared L2 distance (`s += (a[i] - b[i]) * (a[i] - b[i])`), in-place ReLU activation (`if (y[i] < 0) y[i] = 0` / `y[i] = Math.max(0, y[i])`), and elementwise vector subtract (`y[i] -= x[i]`) across Float64Array & Float32Array beats Node v22 V8 TurboFan JIT by >3x with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): WASM SIMD l2DistF32(1536) 8.26x vs V8 (>1M ops/sec), reluF32 3.32x, vecSubF64 3.50x.",
  },
  exocompStdioHybridDtsAndSdkWasmMemAlloc: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `eval_hybrid` (Tier 1 WASM AOT + cached Tier 0 fallback) and `dts` ops to `--stdio` NDJSON protocol (bringing --stdio, --mcp, and serve to 100% parity) plus ergonomic auto-growing TypedArray linear-memory allocators (`allocFloat64`/`allocFloat32`/`allocInt32`/`allocUint8`/`resetAlloc`) on `WasmAotInstance` in src/sdk.ts improves embedding DX/AX with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `--stdio` eval_hybrid/dts & auto-growing TypedArray allocators verified in test/sdk.test.ts and test/cli.test.ts.",
  },
  phase5WasmSimdUint8Byte32Kernels: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iteration 2x-unrolled WASM 128-bit SIMD Uint8Array byte kernels in src/aot/wasm_aot.verin — byte sum (`i16x8.extadd_pairwise_i8x16_u` + `i32x4.extadd_pairwise_i16x8_u`, overflow-guarded), XOR mask (`i8x16.splat` + `v128.xor`), and byte fill (`i8x16.splat` + `v128.store`) — beats Node v22 V8 TurboFan JIT by >10x on 16KB buffers with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 32B/iter U8 SIMD xorMaskU8 54.8x (23.5 GB/s), fillU8 43.5x (34.2 GB/s), sumU8 16.9x vs V8 JIT.",
  },
  exocompRunnableExamplesAndStdioBatch: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding CI-verified runnable TypeScript quickstarts (`examples/agent-code-mode.ts` and `examples/simd-vector-search.ts`) plus `--stdio` `batch` op (multi-script execution with optional hybrid Tier 1 AOT in one NDJSON roundtrip) boosts developer onboarding & multi-turn agent throughput with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): runnable examples/agent-code-mode.ts, examples/simd-vector-search.ts & `--stdio` batch op verified in CI.",
  },
  phase5WasmSimdU8CountEqCopyAndXorBuf: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter WASM 128-bit SIMD Uint8Array byte-occurrence counting (`if (buf[i] === ch) count++` via `i8x16.eq` + `i8x16.bitmask` + `i32.popcnt`), fast buffer copy (`dst[i] = src[i]`, non-aliasing guarded), and 2-buffer XOR (`dst[i] = dst[i] ^ src[i]`, non-aliasing guarded) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >15x on 16KB text/packet buffers with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 32B/iter U8 SIMD countByte 31.5x (14.4 GB/s), copyU8 28.3x (21.6 GB/s), xorBufU8 36.1x (21.4 GB/s) vs V8 JIT.",
  },
  exocompServeBatchAndMcpSnapshotResume: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `POST /batch` (with optional `hybrid: true`) to `exocomp serve` and exposing `exocomp_snapshot` & `exocomp_resume` (SPEC 12 EXOC durable checkpoints) on `exocomp --mcp` completes a 100% unified capability matrix across --stdio, --mcp, and HTTP serve with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp serve` POST /batch & MCP `exocomp_snapshot`/`exocomp_resume` verified in test/cli.test.ts.",
  },
  phase5WasmSimdU8MemchrAndMemcmpEq: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter early-exit WASM 128-bit SIMD Uint8Array byte search (`memchr` / `if (buf[i] === ch) return i;` via `i8x16.eq` + `i8x16.bitmask` + `i32.ctz`, target-range guarded) and buffer equality (`if (a[i] !== b[i]) return 0;` via `i8x16.eq` + `i8x16.all_true`) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >15x on 16KB buffers with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 32B/iter U8 SIMD indexOfByte (memchr) 35.3x (18.6 GB/s) & 1-branch bytesEqual (memcmp) 34.3x (14.6 GB/s) vs V8 JIT.",
  },
  exocompSdkDtsAndDoctorSimdProbe: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `sandbox.dts(code)` (and idempotent `sandbox.close()`) to src/sdk.ts plus a live WASM 128-bit SIMD AOT verification probe in `exocomp doctor` improves embedding SDK completeness and operator diagnostics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `sandbox.dts()`, idempotent `sandbox.close()`, and `exocomp doctor` live `phase5WasmSimd` probe verified in CI.",
  },
  phase5WasmSimdI32VectorAndF32FillKernels: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 8-element/iter (32-byte/iter, 2x-unrolled 4-wide i32x4/f32x4) WASM 128-bit SIMD kernels in src/aot/wasm_aot.verin for Int32Array fill (`i32x4.splat`), add (`i32x4.add`), sub (`i32x4.sub`), xor (`v128.xor`), Math.imul (`i32x4.mul`), and native Float32Array fill (`f32.demote_f64` + `f32x4.splat`) beats Node v22 V8 TurboFan JIT by >5x on 4096-element arrays with 100% bit-exact JS wraparound parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 8-elem/iter i32x4 & f32x4 kernels (addI32 9.61x, xorI32 8.85x, imulI32 7.71x, fillI32 7.43x, fillF32 7.23x, subI32 6.95x vs V8 JIT).",
  },
  exocompSdkCompileKernelAndMcpBatch: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding ergonomic `sandbox.compileKernel(source)` in src/sdk.ts (auto-marshaling JS Float64Array/Float32Array/Int32Array/Uint8Array with zero-copy fast path for WASM-backed views and in-place writeback) plus `exocomp_batch` in `exocomp --mcp` (9 MCP tools, 100% transport parity across --stdio, --mcp, and serve) significantly reduces embedding boilerplate and completes agent transport parity with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `sandbox.compileKernel()` & MCP `exocomp_batch` verified in CI.",
  },
  phase5WasmSimd3ArrayOutOfPlaceAndCopyKernels: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 3-array out-of-place WASM 128-bit SIMD vector kernels (`out[i] = a[i] + b[i]`, `out[i] = a[i] - b[i]`, `out[i] = a[i] * b[i]` on Float64Array/Float32Array and 8-elem/iter `+`, `-`, `^`, `Math.imul` on Int32Array, plus 32B/iter bitwise copy `out[i] = a[i]` across Float64Array/Float32Array/Int32Array, all guarded by sound non-aliasing checks) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >3x-10x on 4096-element arrays with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 3-array out-of-place & 32B/iter copy SIMD kernels (copyF32 12.30x, sub3F32 7.21x, add3I32 6.97x, copyF64 5.74x vs V8 JIT).",
  },
  exocompExplainCliAndServerMetrics: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp explain <file.ts> [--json]` (showing security/tool manifest, per-function Tier 1 WASM AOT + 128-bit SIMD vs Tier 0 VM fallback reasons with actionable optimization hints) and `GET /metrics` (Prometheus text & `?format=json` telemetry) on `exocomp serve` improves developer/agent DX and production observability with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp explain` & `GET /metrics` verified in CI.",
  },
  phase5AotModuleNumericConstsAndMathConstants: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Supporting top-level `const` numeric/boolean globals and `Math.PI`/`E`/`SQRT2`/`SQRT1_2`/`LN2`/`LN10`/`LOG2E`/`LOG10E` constants in src/aot/guard.verin, src/aot/wasm_aot.verin (inlined as zero-overhead f64.const immediates and allowed in SIMD fill/scale loops), and src/aot/llvm_aot.verin eliminates unnecessary Tier 0 VM fallbacks on real-world numeric TS scripts, unlocking >200x Tier 1 WASM/LLVM AOT speedups with 100% bit-exact IEEE-754 parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): module-level `const` globals & 8 IEEE-754 `Math.*` constants across WASM/SIMD/LLVM (`1,559x` over Tier 0 VM).",
  },
  expandedTsCorpus50RealWorldPrograms: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding the standalone TypeScript verification corpus from 40 to 50 real-world systems & AI-agent programs (SemVer solver, HTTP param router, SQL WHERE engine, A* grid pathfinder, Markdown table parser, Tarjan SCC, Circuit Breaker FSM, Count-Min Sketch, Fixed-Point Ledger, JWT claims verifier) verified 4-way (Safe WASM == Fast WASM == LLVM Native == Node.js V8) strengthens real-world TypeScript correctness and DX with zero runtime regression.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "BANKED (proven across 7 cycles; now expanded to 60 programs): 50/50 4-way parity & chained non-null assertion fix in src/parser.verin.",
  },
  phase5AotDoWhileLogicalOpsAndWasmSimdClampBias: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding short-circuit `&&`/`||` (`NK_LOGICAL`) and `do { ... } while` (`NK_DO_WHILE`) across src/aot/guard.verin, wasm_aot.verin, and llvm_aot.verin — plus WASM 128-bit SIMD in-place vector clamp (`y[i] = Math.min(hi, Math.max(lo, y[i]))`) and scalar bias/offset (`y[i] += bias` across Float64Array, Float32Array, and 8-elem/iter Int32Array) — eliminates Tier 0 fallbacks on real numeric TS control flow and beats Node v22 V8 TurboFan JIT by >3x-9x on clamp & bias kernels with 100% parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): short-circuit `&&`/`||`, `do..while`, and WASM SIMD clamp/bias (`addBiasI32` 16.67x, `addBiasF64` 4.65x vs V8 JIT).",
  },
  exocompC11EmbedExampleAndPackageExports: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding a CI-verified standalone C11 embedding example (`examples/embed.c` linking `dist/libexocomp.a` + `dist/exocomp.h` under zero ambient OS caps) and enriching `package.json` with standard `exports`, `bin`, and quickstart scripts improves native C/C++/Rust/Go and TypeScript embedding DX with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `examples/embed.c` C11 FFI link (0 ambient OS syscalls) & `package.json` exports verified in CI.",
  },
  phase5WasmSimdI32x4MinMaxSumAndBitwiseMasks: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Upgrading Int32Array max/min reductions to native 8-elem/iter (32B/iter) `i32x4.max_s`/`i32x4.min_s` (handling -Infinity/Infinity/NaN initializers via exact scalar tail combine) and Int32Array sum to 8-elem/iter `i64x2` widened integer accumulation (`i64x2.extend_low/high_i32x4_s` + `i64x2.add`), plus adding 8-elem/iter `Int32Array` bitwise `&`/`|`/`^` scalar mask & 2-array ops (`v128.and`/`v128.or`/`v128.xor`) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >6x-15x (2x+ faster than prior f64x2 i32 reductions) with 100% parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 8-elem/iter i32x4 max/min/bitwise & i64x2 sum (`minI32` 20.50x, `andMaskI32` 15.81x, `maxI32` 12.03x vs V8 JIT).",
  },
  exocompExplainAcrossMcpServeAndStdio: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Exposing `explain` (security/tool manifest + Tier 1 WASM AOT/SIMD vs Tier 0 fallback with actionable self-correction hints) uniformly across `exocomp --mcp` (`exocomp_explain`, 10 MCP tools), `exocomp serve` (`POST /explain`), and `exocomp --stdio` (`op: 'explain'`) lets AI agents self-optimize generated TypeScript kernels into Tier 1 SIMD with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): uniform `explainCode()` across CLI, MCP, HTTP serve, and `--stdio` verified in CI.",
  },
  phase5WasmSimdU8AsciiValidationCaseAndReplace: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter branchless WASM 128-bit SIMD Uint8Array text/protocol kernels in src/aot/wasm_aot.verin — `isAscii` (`v128.or` + `i8x16.bitmask`), `toLowerAscii`/`toUpperAscii` (`i8x16.sub` + `i8x16.le_u(25)` + masked `+/- 32`), and `replaceByte` (`i8x16.eq` + `v128.bitselect`, range-guarded) — beats Node v22 V8 TurboFan JIT by >30x on 16KB text buffers with 100% parity and zero Tier 0 VM bloat.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 32B/iter Uint8Array ASCII validation, case folding & replace (`isAscii` 69.94x, `toLowerAscii` 44.81x, `replaceByte` 38.72x vs V8 JIT).",
  },
  exocompSdkExplainAndKernelDocs: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Exposing `sandbox.explain(code)` in src/sdk.ts (reusing shared `explainCode` for 100% SDK/CLI/MCP/serve/stdio parity) and documenting `compileKernel()` + `explain()` in README.md improves embedding DX with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `sandbox.explain()` + `compileKernel()` SDK & README quickstart verified in CI.",
  },
  phase5WasmSimdF32Native8WideAndMathFround: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding hardware `Math.fround` to WASM & LLVM AOT and upgrading Float32Array ReLU, max/min reductions, abs (`y[i] = Math.abs(y[i])`), and negate (`y[i] = -y[i]`) to native 8-float/iter (32B/iter) `f32x4` SIMD (`f32x4.pmax`/`pmin`/`max`/`min`/`abs`/`neg`) plus 4-double/iter `f64x2.abs`/`neg` in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >5x-15x (2x+ faster than prior f64x2 f32 paths) with 100% bit-exact NaN/-0 parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `Math.fround` + 8-wide `f32x4` ReLU/abs/neg/max/min & `f64x2` abs/neg (`negF32` 8.68x, `absF32` 8.52x, `reluF32` 7.58x vs V8 JIT).",
  },
  exocompServeCorsAndBearerAuth: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `--cors` (CORS headers + `OPTIONS` 204 preflight) and optional `--token <secret>` (`Authorization: Bearer` enforcement on POST endpoints with 401 rejection, keeping `GET /health` open for liveness probes) to `exocomp serve` makes the local HTTP sandbox directly usable from browser AI playgrounds and authenticated services with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp serve --cors --token <secret>` CORS preflight & Bearer auth verified in CI.",
  },
  phase5WasmSimdHardwareSqrtRoundingAndF32Clamp: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding hardware 128-bit WASM SIMD elementwise `Math.sqrt`, `Math.floor`, `Math.ceil`, and `Math.trunc` for both `Float32Array` (8 floats/iter via `f32x4.sqrt`/`floor`/`ceil`/`trunc`) and `Float64Array` (4 doubles/iter via `f64x2.sqrt`/`floor`/`ceil`/`trunc`) — both in-place (`y[i] = Math.op(y[i])`) and out-of-place (`out[i] = Math.op(a[i])`, alias-guarded) — plus upgrading `Float32Array` vector clamp (`Math.min(hi, Math.max(lo, y[i]))`) to native 8-float/iter `f32x4` with f32-exact `lo`/`hi` guard in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >4x-12x with 0-ULP IEEE-754 parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): hardware SIMD sqrt/floor/ceil/trunc (`ceilF32` 10.80x, `floorF32` 10.45x, `sqrtOutF32` 9.93x vs V8 JIT) + 8-wide `f32x4` clamp.",
  },
  exocompCliInitAndBenchCompareV8: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp init [dir]` (zero-dependency TypeScript Code Mode + SIMD starter scaffold: `agent.ts`, `kernel.ts`, `tools.d.ts`, `README.md`) and `exocomp bench <file.ts> --compare-v8 [--json]` (side-by-side Exocomp Tier 0 + Tier 1 AOT vs Node.js V8 speedup comparison) improves first-run developer onboarding and benchmarking DX with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp init` starter scaffolder & `exocomp bench --compare-v8` verified in CI.",
  },
  phase5AotSwitchStatementAndSmallIntPow: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Supporting TypeScript `switch (expr) { case ...: ... default: ... }` (including fall-through, `default`-first, loop-nested `break`/`continue`, and adaptive O(1) WASM `br_table` for >=8 dense integer cases) plus 0-ULP-exact small-integer exponentiation (`x ** 0|1|2|-1`, `Math.pow(x, 0|1|2|-1)`) across src/aot/guard.verin, src/aot/wasm_aot.verin, and src/aot/llvm_aot.verin eliminates Tier 0 VM fallbacks on state machines, parsers, and polynomial math, delivering >500x speedups over Tier 0 VM with 0-ULP parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): TS `switch` (adaptive O(1) WASM `br_table`) + exact small-int pow (`fsmDispatch(4000)` 913.7x vs Tier 0 VM).",
  },
  exocompSdkRunAgentHooksAndAbortSignal: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding structured lifecycle hooks (`onToolCall`, `onTurn`) and cooperative cancellation (`signal?: AbortSignal`, `timeoutMs?: number` returning `status: 'aborted'`) to `sandbox.runAgent()` in src/sdk.ts makes Exocomp directly production-ready for streaming AI agent observability and timeout enforcement with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `onToolCall`, `onTurn`, `AbortSignal`, and `timeoutMs` on `sandbox.runAgent()` verified in CI.",
  },
  tier0RegexNfaCompilationCache: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Caching compiled Thompson NFA `RegexProg` instances by `(patStrId, flagsBits)` in a flat SoA `RegexCache` on `Arena` (zero initial allocation when unused, zero pattern-string allocation on cache hit via `findCached`) eliminates redundant `regex.compile()` allocations across `.test()`, `.exec()`, `String.match`, `search`, `replace`, and `split`, accelerating regex-heavy workloads with zero regression on core Tier 0 `benchMs`.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): flat SoA `RegexCache` on `Arena` (`2.19x` speedup on repeated RegExp loop, `-9.25%` core Tier 0 ABBA).",
  },
  expandedTsCorpus60RealWorldPrograms: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding `test/corpus/` from 50 to 60 standalone real-world TypeScript programs (Bloom Filter, EventEmitter, Sliding-Window Rate Limiter, HTML Tokenizer, Glob Matcher, Merkle Tree, Raft Log Replication, Matrix LU Solver, Myers Diff, Cron Next-Trigger Evaluator) verified across all 4 engines (`Safe WASM == Fast WASM == LLVM Native == Node.js V8`) hardens real-world TypeScript compatibility and surfaces edge-case gaps with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 60/60 4-way TS corpus + destructuring parameter support in src/parser.verin.",
  },
  phase5WasmSimdF64DivAndF32Native8WideMulScale: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Upgrading Float32Array elementwise multiplication (`y[i] *= x[i]`, `out[i] = a[i] * b[i]`, and f32-exact `y[i] *= alpha`) to native 8-float/iter (32B/iter) `f32x4.mul` (mathematically 0-ULP bit-exact for all 2^64 float32 pairs!) AND adding 128-bit WASM SIMD vector division (`y[i] /= x[i]`, `out[i] = a[i] / b[i]`, and `y[i] /= norm` scalar normalization via `f64x2.div`) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >3x-10x with 0-ULP IEEE-754 parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): native 8-wide `f32x4.mul`/`scale` (`mulF32` 9.90x, `mul3F32` 7.73x, `scaleF32` 5.48x) & `f64x2.div` (3.0x–3.2x vs V8 JIT).",
  },
  exocompCliTestFlagsAndMcpStats: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `--filter <substr>`, `--aot` (hybrid Tier 1 WASM AOT reporting), and `--fail-fast` to `exocomp test`, plus exposing `exocomp_stats` (live Tier 0/Tier 1 eval counts, AOT cache hit rate, cumulative fuel) on `exocomp --mcp` (11 MCP tools), improves CI test runner DX and MCP agent observability with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp test --filter/--aot/--fail-fast` & MCP `exocomp_stats` verified in CI.",
  },
  phase5WasmSimdU8RangeMinMaxBitwiseAndI32AbsNeg: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter WASM 128-bit SIMD Uint8Array kernels — branchless byte-range counting (`if (b[i] >= lo && b[i] <= hi) cnt++` via `i8x16.sub` + `i8x16.le_u` + `bitmask` + `popcnt`), unsigned byte extrema (`maxU8`/`minU8` via `i8x16.max_u`/`min_u`), bitwise masks/2-buffer/invert (`&=`, `|=`, `~b[i]` / `255 - b[i]` via `v128.and`/`or`/`not`) — plus 8-elem/iter Int32Array `Math.abs`/`-y[i]` (`i32x4.abs`/`neg`, bit-exact even on INT32_MIN) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >10x-50x with 100% parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 10 U8/I32 SIMD kernels (`minU8Math` 71.35x, `maxU8` 47.10x, `countRangeU8` 46.31x, `absI32` 9.87x vs V8) verified in Phase 5Z.",
  },
  exocompCliCheckDirectoryAndStdioStats: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Extending `exocomp check <dir|file.ts> [--json]` to statically audit entire directories of TypeScript agent scripts (reporting per-file pass/fail and combined SPEC 5.2 static tool manifest) and adding `op: 'stats'` to `exocomp --stdio` (completing 4-surface telemetry parity across SDK, MCP, HTTP serve, and stdio) improves CI security-audit DX and agent protocol consistency with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp check <dir>` & `--stdio op: 'stats'` verified in CI.",
  },
  phase5WasmSimdI32x4ShiftsSearchCountAndEq: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 8-elem/iter (32B/iter) WASM 128-bit SIMD Int32Array kernels in src/aot/wasm_aot.verin — bitwise shifts (`<<`, `>>`, `>>>` via `i32x4.shl`/`shr_s`/`shr_u`), branchless `countEqI32` (`i32x4.eq` + `i32x4.bitmask` + `i32.popcnt`), early-exit `indexOfI32` (`i32x4.eq` + `i32x4.bitmask` + `i32.ctz`), 1-branch early-exit `arraysEqualI32` (`i32x4.eq` + `v128.and` + `i32x4.all_true`), and branchless `replaceI32` (`i32x4.eq` + `v128.bitselect`, guarded by exact i32 target check) — beats Node v22 V8 TurboFan JIT by >5x-10x with 100% parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 7 Int32Array SIMD kernels (`replaceI32` 10.46x, `arraysEqualI32` 9.28x, `countEqI32` 7.52x vs V8) verified in Phase 5AA.",
  },
  exocompCliCompletionAndJsonVersionInfo: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp completion bash|zsh|fish` (tab-completion script generator for all CLI subcommands and flags) and `exocomp --version --json` (machine-readable build/engine/capabilities metadata) to bin/exocomp.ts improves shell ergonomics and CI/agent feature probing with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `exocomp completion bash|zsh|fish` & `--version --json` verified in CI.",
  },
  phase5WasmSimdFloatThresholdCountAndI32RangeClamp: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter WASM 128-bit SIMD threshold counting for Float32Array (8 floats/iter via `f32x4.gt`/`ge`/`lt`/`le` + `i32x4.bitmask` + `i32.popcnt`, exact-f32 guard) and Float64Array (4 doubles/iter via `f64x2.gt`/`ge`/`lt`/`le` + `i64x2.bitmask` + `i32.popcnt`), plus 8-elem/iter Int32Array range count (`i32x4.ge_s`/`le_s` + `v128.and` + `bitmask` + `popcnt`) and Int32Array vector clamp (`i32x4.max_s`/`min_s`) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >3x-18x with 100% IEEE-754/i32 parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 9 F32/F64 threshold count & I32 range/clamp SIMD kernels (`clampI32` 17.94x, `countRangeI32` 9.30x, `countLeF32` 6.13x vs V8) verified in Phase 5AB.",
  },
  exocompMcpResourcesCapabilitiesAndStats: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding MCP `resources/list` and `resources/read` support to `exocomp --mcp` in bin/exocomp.ts exposing live `exocomp://capabilities` (zero-cap security profile, AOT/SIMD targets, tool manifest) and `exocomp://stats` (live Tier 0/Tier 1 evals, AOT cache hits, fuel) lets MCP AI clients inspect sandbox posture and telemetry natively with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): MCP `resources/list` & `resources/read` (`exocomp://capabilities`, `exocomp://stats`) verified in CI.",
  },
  phase5LlvmAotTranscendentalMathIntrinsics: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding target-aware transcendental math intrinsic support (`Math.exp`, `Math.log`, `Math.log2`, `Math.log10`, `Math.sin`, `Math.cos`, `Math.tan`, `Math.tanh`, `Math.atan2`, and general `Math.pow(x, y)` / `x ** y`) plus global `Infinity`/`NaN` constants to src/aot/guard.verin (`buildModTableForTarget(ast, allowTranscendental)`), src/aot/wasm_aot.verin, and src/aot/llvm_aot.verin (`@llvm.exp/log/log2/log10/sin/cos/pow.f64`, `@tan`, `@tanh`, `@atan2`) unlocks native LLVM `-O3` AOT compilation of AI/ML softmax, sigmoid, GELU, cross-entropy, and DSP trig loops while keeping standalone zero-import WASM AOT 100% sound on Tier 0 fallback.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): LLVM IR transcendentals (`sigmoidVec` 2.20x, `softmaxEntropy` 1.88x / 60,525x vs Tier 0, `geluVec` 1.18x vs V8) verified in Phase 5AC.",
  },
  expandedTsCorpus70RealWorldPrograms: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding `test/corpus/` from 60 to 70 standalone real-world TypeScript programs (Base64url RFC 4648, Prefix Trie Autocomplete, Binary Min-Heap Dijkstra, Kahn Topological Sort, RFC 4180 CSV Parser, Huffman Coding, RFC 6902 JSON Patch, Vector Cosine k-NN Search, Mini SQL Hash Join + GROUP BY, LZ77 Sliding-Window Codec) verified 4-way (`Safe WASM == Fast WASM == LLVM Native == Node.js V8`) hardens real-world TypeScript fidelity with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (superseded by 80-program corpus): 70/70 4-way parity verified across 7 cycles.",
  },
  tier0RegisterResidentPcAndCallFastPath: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Keeping the Tier 0 VM program counter (`pc`) in a scalar local register (eliminating per-instruction `frPc[fp]` array load+store and per-jump `frPc[fp]` read-modify-write) and adding a fast-path `OP_CALL` (opcode 42) closure dispatch before rare bound/namespace/Proxy/Reflect checks in src/vm.verin reduces Tier 0 `benchMs` across both Fast WASM and LLVM Native with 100% 4-way parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "TOMBSTONED & REVERTED: Counterbalanced ABBA (`experiments/bench.ts ab`, `n=15`) showed `42.048ms -> 44.514ms` (`+2.466ms` / `+5.87%`, `p=0.1035`, `CI95=[-0.57, +5.50]`). Duplicating the 40-line `OP_CALL` fast path inside the giant `runVm` dispatch function increased register pressure / WASM spill overhead; reverted `src/vm.verin` cleanly.",
  },
  phase5WasmSimdElementwiseMinMaxAllTypedArrays: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter WASM 128-bit SIMD elementwise 2-array (`y[i] = Math.max/min(y[i], x[i])`) and 3-array out-of-place (`out[i] = Math.max/min(a[i], b[i])`, alias-guarded) across all 4 TypedArrays — Float32Array (`f32x4.max`/`min`, 8 floats/iter), Float64Array (`f64x2.max`/`min`, 4 doubles/iter), Int32Array (`i32x4.max_s`/`min_s`, 8 elems/iter), and Uint8Array (`i8x16.max_u`/`min_u`, 32 bytes/iter) — in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >4x-41x with 100% Object.is IEEE-754/integer parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 8 elementwise min/max SIMD kernels across all 4 TypedArrays (`min3U8` 41.27x, `maxBufU8` 30.59x, `maxBufI32` 14.22x, `min3F32` 7.40x, `min3F64` 4.97x vs V8) verified in Phase 5AD.",
  },
  exocompSdkToolTraceAndRetryPolicy: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding structured `toolTrace` telemetry (`turn`, `callId`, `tool`, `durationMs`, `attempts`, `ok`, `error`) plus optional `toolRetries` and `toolTimeoutMs` resilience policies to `sandbox.runAgent()` in src/sdk.ts improves AI Agent observability and reliability in production hosts with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): SDK `toolTrace`, `toolRetries`, and `toolTimeoutMs` verified in CI.",
  },
  phase5WasmSimdFloatEqIndexOfAndU8I32Bitwise3: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 32-byte/iter WASM 128-bit SIMD 3-array out-of-place bitwise `&`/`|`/`^` on Uint8Array (`out[i] = a[i] &/|/^ b[i]`) and `&`/`|` on Int32Array, plus 1-branch early-exit `Float32Array`/`Float64Array` array equality (`f32x4.eq`/`f64x2.eq` + `v128.and` + `i32x4/i64x2.all_true`) and early-exit `Float32Array`/`Float64Array` `indexOf` (`eq` + `bitmask` + `i32.ctz`, exact-f32 guarded) in src/aot/wasm_aot.verin beats Node v22 V8 TurboFan JIT by >1.5x-35x with 100% IEEE-754/integer parity and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 9 3-array bitwise & early-exit F32/F64 search SIMD kernels (`xor3U8` 35.56x, `eqF32` 10.00x, `and3I32` 6.37x, `indexOfF32` 4.69x vs V8) verified in Phase 5AE.",
  },
  exocompServeOpenApiSchemaAndInspectEndpoint: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `GET /openapi.json` (OpenAPI 3.1 machine-readable schema documenting all Exocomp HTTP Code Mode endpoints and zero-cap security posture) and `POST /inspect` (returning verified bytecode, Type Sidecar, PIC count, and SPEC 5.2 tool manifest) to `exocomp serve` in bin/exocomp.ts enables zero-config AI tool discovery and completes HTTP/CLI/SDK parity with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): HTTP `GET /openapi.json` (OpenAPI 3.1.0) & `POST /inspect` verified in CI.",
  },
  tier0BackEdgeFuelAndAllocOomHoist: {
    status: "dilutive",
    default: false,
    since: "2026-12-03",
    hypothesis:
      "Hoisting the per-instruction `a.oom` load/branch and per-instruction `fuel -= 1; if fuel <= 0` check out of the top of the Tier 0 VM dispatch loop in src/vm.verin — debiting/checking fuel at backward jumps, function calls, traps, regex steps, and allocations (SPEC Section 6.2) and checking `a.oom` on calls/back-edges/returns — shrinks the hot dispatch header and measurably reduces Tier 0 `benchMs` in counterbalanced ABBA (`experiments/bench.ts ab`) while preserving 100% deterministic OutOfFuel/OutOfMemory enforcement and 4-way parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "TOMBSTONED & REVERTED: Counterbalanced ABBA (`experiments/bench.ts ab`) did not reach statistical significance at n=15 (`71.591ms -> 68.228ms`, `-4.7%`, `p=0.456`) or n=25 (`43.368ms -> 41.641ms`, `-3.98%`, `p=0.375`, `CI95=[-5.67, +2.22]`). Reverted `src/vm.verin` cleanly to preserve per-instruction fuel granularity without unproven gain.",
  },
  phase5AotUnannotatedJsClosedScriptInference: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding sound closed-script numeric type inference in src/aot/guard.verin so unannotated JavaScript helper functions (no explicit TS type annotations, all call sites provably numeric inside a closed top-level script) automatically compile to Tier 1 WASM AOT & LLVM `-O3` (`__exo_main()`) while preserving strict explicit-signature rules for library exports unlocks >500x speedups over Tier 0 VM and >2x speedups over Node v22 V8 TurboFan JIT on plain unannotated JS.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): zero-annotation closed-script numeric inference (`fib(26)` 2.14x vs V8, `sumPrimes(4000)` 4,209x vs Tier 0 / 1.35x vs V8) verified in Phase 5AF.",
  },
  phase5AotLocalTypedArrayAllocAndSimdMain: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Supporting constant-size local `new Float64Array(N)` / `Float32Array(N)` / `Int32Array(N)` / `Uint8Array(N)` allocations and `.length` properties inside top-level `__exo_main()` scripts across src/aot/guard.verin, src/aot/wasm_aot.verin (16B-aligned static linear memory + bulk `memory.fill` zero-init + full 128-bit WASM SIMD on `a.length` loops), and src/aot/llvm_aot.verin (`alloca [N x T]` + `@llvm.memset`) unlocks >1,000x speedups over Tier 0 VM and beats Node v22 V8 TurboFan JIT on self-contained zero-annotation JS TypedArray scripts via `eval --aot` and `evalHybrid()`.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): local static TypedArray allocations + 128-bit SIMD in `__exo_main()` (`localF32_dot4096` 14.94x vs V8, `localU8_xorSum16K` 78.55x vs V8) verified in Phase 5AG.",
  },
  exocompExplainHasMainAndReadmeRefresh: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Enriching `explainCode()` (`exocomp explain`, SDK `sandbox.explain()`, MCP `exocomp_explain`, HTTP `/explain`, `--stdio explain`) to report `hasMain` (whether the entire top-level script auto-promotes to Tier 1 WASM AOT/SIMD) and refreshing README.md with current verified benchmarks and features improves agent & developer AOT visibility with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `explainCode()` `hasMain`/`mainSimd`/`usesMemory`/`llvmHasMain` parity verified across CLI, SDK, MCP, HTTP, and stdio.",
  },
  phase5AotUnannotatedTypedArrayParamInference: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding sound call-site TypedArray parameter type inference for unannotated JS helper functions in closed top-level scripts in src/aot/guard.verin (propagating monomorphic `Float64Array`/`Float32Array`/`Int32Array`/`Uint8Array` types from local `new TypedArray(N)` allocations through direct & nested helper calls while rejecting polymorphic/conflicting call sites back to Tier 0) unlocks full 128-bit WASM SIMD & LLVM `-O3` compilation for modular zero-annotation JS TypedArray scripts, beating Node v22 V8 TurboFan JIT by >5x-30x with 100% soundness.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): call-site TypedArray parameter inference for unannotated helpers (`modularF32_saxpyDot4096` 12.33x vs V8, `modularU8_xorSum16K` 65.82x vs V8) verified in Phase 5AH.",
  },
  exocompSdkIsolatePoolConcurrentExec: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `createExocompPool({ size, mode, defaultFuel, defaultMemBytes })` to src/sdk.ts with FIFO bounded-concurrency worker scheduling, `eval`/`evalHybrid`/`runAgent`/`evalAll`/`check`/`explain`, aggregated pool `stats()` (`size`, `busy`, `idle`, `queued`, `totalTasks`, Tier 0/1 & AOT cache metrics), and clean `close()` improves production multi-agent SDK DX/AX with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): `createExocompPool` bounded concurrency, `evalAll`, `runAgentAll`, `profile`, `stats()`, and `close()` verified in test/sdk.test.ts.",
  },
  phase5WasmSimdU8SatAddSubAvgrAbsDiff: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 10 32-byte/iter WASM 128-bit SIMD `Uint8Array` image/pixel arithmetic kernels in src/aot/wasm_aot.verin — saturating scalar/2-buf/3-buf add (`Math.min(255, a + b)` via `i8x16.add_sat_u`) and sub (`Math.max(0, a - b)` via `i8x16.sub_sat_u`), hardware rounding pixel average (`(a[i] + b[i] + 1) >> 1` via `i8x16.avgr_u`), branchless L1 pixel diff (`Math.abs(a[i] - b[i])` via `sub_sat_u` + `v128.or`), and wrapping `y[i] += x[i]` / `y[i] -= x[i]` (`i8x16.add`/`sub`) — beats Node v22 V8 TurboFan JIT by >20x-50x with 100% byte-exact parity across all 256×256 byte pairs and zero Tier 0 VM overhead.",
    metric: "benchMs, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles): 10 32B/iter Uint8Array image/pixel SIMD kernels (darkenU8 47.87x, brightenU8 43.67x, addSat3U8 47.01x, blendAvgU8 25.71x vs V8) verified in Phase 5AI.",
  },
  expandedTsCorpus80RealWorldPrograms: {
    status: "banked",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding `test/corpus/` from 70 to 80 standalone real-world TypeScript programs (Union-Find Kruskal MST, Iterative Segment Tree RMQ, Double-Hash Bloom Filter, KMP String Search, Wagner-Fischer Levenshtein Edit Distance, 5-Field POSIX Cron Parser, HTTP Param/Wildcard URL Router, Inline Markdown-to-HTML Parser, Gaussian Elimination LU Linear Solver, Event-Sourced Bank Ledger) verified 100% 4-way (`Safe WASM == Fast WASM == LLVM Native == Node.js V8`) strengthens real-world TypeScript coverage with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "BANKED (proven across 7 cycles; superseded by 100-program 4-way TS corpus): 80/80 standalone .ts corpus programs verified 4-way.",
  },
  phase5AotLocalDenseNumericArraysInMain: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Lowering non-escaping fixed-length dense numeric JS arrays in `__exo_main()` — numeric array literals `[e0, e1, ...]` (`<= 1024` const numeric elements) and `new Array(N).fill(constNum)` (`0 <= N <= 65536`) — to 16B-aligned `VT_F64_ARR` linear memory (WASM + bulk `memory.fill`/init loop + full 128-bit SIMD & call-site helper inference) and `alloca [N x double]` (LLVM `-O3`) in src/aot/guard.verin, wasm_aot.verin, and llvm_aot.verin unlocks >1,000x speedups over Tier 0 VM and beats Node v22 V8 TurboFan JIT on idiomatic plain-JS array DP/sieve/vector scripts while soundly falling back to Tier 0 for `.push`/heterogeneous/escaping arrays.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AJ, 36/36 PASS): plain-JS `[...]` & `new Array(N).fill(v)` compile to Safe==Fast byte-identical WASM (`hasMain=true`, `mainSimd=true`, call-site helper SIMD inference) & `opt -passes=verify`/`clang -O3` LLVM native matching V8 & Tier 0 bit-for-bit, while rejecting all 5 negative guards (bare `new Array(8)` holes, string elems, sparse holes, `.push()`, escaping array). Benchmark (n=15, warmup=3, zero annotations, zero TypedArrays): `plainJsArrayDot4096` (494B .wasm) = 5.57us (**4.92x faster than Node V8 JIT** 27.40us & **102,377x vs Tier 0 VM** 570.07ms); `plainJsSieve4096` (271B .wasm) = 40.62us (**848x vs Tier 0 VM**); `plainJsFibDp4096` (340B .wasm) = 63.64us (**542x vs Tier 0 VM**).",
  },
  exocompCliProfileSubcommand: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp profile <file.ts | -e code> [--iters N] [--compare-v8] [--json]` (and registering `profile` in `exocomp completion bash|zsh|fish`) to bin/exocomp.ts gives developers and AI agents a unified one-command tier, bytecode, fuel/memory, AOT/SIMD speedup, and optional V8 parity+speedup profiler with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts PASS (dxAxScore=100/100): verified `exocomp profile -e ... --iters 3 --compare-v8 --json` and human output reporting Tier 0 VM median/cold/fuel/mem, Tier 1 WASM + 128-bit SIMD compile/median/speedup, Node V8 parity & speedup, and shell completion registration.",
  },
  phase5AotArrowHelpersAndSimdArrayFill: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Preserving arrow-function return-type annotations in src/parser.verin, promoting non-capturing top-level `const f = (...) => ...` arrow functions (both concise expression & block bodies) and `const f = function(...) {}` expressions across src/aot/guard.verin, wasm_aot.verin, and llvm_aot.verin (with TDZ soundness & call-site TypedArray SIMD inference), and upgrading `new Array(N).fill(nonZero)` initialization in wasm_aot.verin to 32-byte/iter `f64x2.splat` + 2×`v128.store` cuts `plainJsArrayDot4096` latency significantly (>6x-9x vs V8 JIT) while unlocking modern arrow-heavy TS/JS AOT+SIMD with 100% soundness.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AK, 37/37 PASS): typed TS arrow libraries (`sq`, `dot`, `addFn`) and zero-annotation plain JS arrow/funcExpr scripts with 32B/iter SIMD `new Array(N).fill(nonZero)` (incl. odd tail N=7) compile cleanly to Safe==Fast byte-identical `.wasm` & `opt -passes=verify`/`clang -O3` LLVM native matching V8 bit-for-bit, while rejecting all 3 soundness guards (TDZ order, mutable `let`, closure capture). Benchmark (n=15, zero annotations, zero TypedArrays): `arrowDot4096_plainJs` (555B .wasm) = 4.09us (**7.88x faster than Node V8 JIT** 32.20us & **9,415x vs Tier 0 VM** 38.48ms); `plainJsArrayDot4096_simdFill` (520B .wasm) = 5.66us (**7.01x faster than V8 JIT** 39.72us & **108,591x vs Tier 0 VM** 614.80ms).",
  },
  exocompMcpProfileToolAndSdkRunAgentAll: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp_profile` as the 12th MCP tool on `exocomp --mcp` in bin/exocomp.ts (returning Tier 0 fuel/mem/timing, Tier 1 WASM+SIMD eligibility/speedup, and bytecode telemetry) and adding `pool.runAgentAll(tasks)` to `createExocompPool()` in src/sdk.ts improves AI agent self-profiling and concurrent multi-agent batch ergonomics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts (dxAxScore=100/100) & test/sdk.test.ts (2/2 PASS): verified MCP exposing 12 tools including `exocomp_profile` returning Tier 0 fuel/timing & Tier 1 eligibility/speedup, and `pool.runAgentAll()` running 5 concurrent multi-turn Code Mode agents capped at `size=2` in exact input order.",
  },
  phase5AotLocalNumericObjectSroa: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing Scalar Replacement of Aggregates (SROA) for non-escaping local numeric JS object literals (`const p = { x: 0, y: 0, ... }`, up to 16 static fields, reads/writes/compound-assign/update `p.x++`) across src/aot/guard.verin, wasm_aot.verin, and llvm_aot.verin lowers heap-allocated JS objects to zero-allocation scalar WASM `f64` locals & LLVM `alloca double` SSA registers — unlocking >1,000x speedups over Tier 0 VM and beating Node v22 V8 TurboFan JIT on object-state numeric loops with 100% soundness (escaping/unknown-prop/computed/spread/getter objects fall back to Tier 0).",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AL, 38/38 PASS): plain-JS local numeric objects (`integrate` physics helper `usesMemory=false` + `__exo_main` `stats` & shorthand `{ a, b }`) compile to Safe==Fast byte-identical WASM & `opt -passes=verify`/`clang -O3` LLVM native matching V8 & Tier 0 bit-for-bit, while rejecting all 7 negative guards (escapingObj, unknownProp, dupKey, computedKey, spreadObj, getterObj, stringField). Benchmark (n=15, warmup=3, zero annotations): `sroaPhysics100K` (244B .wasm, zero linear memory!) = 187.47us (**1.21x faster than Node V8 JIT** 226.92us); `sroaStats4096` (372B .wasm) = 27.45us (**1.37x faster than Node V8 JIT** 37.58us & **8,670x vs Tier 0 VM** 238.00ms).",
  },
  exocompServeProfileEndpointAndOpenApiUpdate: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `POST /profile` to `exocomp serve` in bin/exocomp.ts and documenting it in `GET /openapi.json` (14 HTTP routes total) completes full 3-surface `profile` parity across CLI, MCP (`exocomp_profile`), and HTTP `serve` with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts PASS (dxAxScore=100/100): verified `GET /openapi.json` listing `/profile` (14 HTTP routes) and authenticated `POST /profile` profiling an SROA object script (`value=42`, `tier1.eligible=true`, `tier0.fuelUsed>0`).",
  },
  phase5AotForOfSimdAndDestructuring: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding Tier 1 AOT support for `for (const v of arr)` loops over local static TypedArrays and dense numeric JS arrays (including nested loops, `break`/`continue`, and 128-bit WASM SIMD `for..of` sum acceleration across Float64/Float32/Int32/Uint8) plus `const { x, y: z } = obj` object destructuring on SROA objects and `const [a, b] = arr` / `[e0, e1]` array destructuring across src/aot/guard.verin, wasm_aot.verin, and llvm_aot.verin unlocks >5x-50x speedups vs Node v22 V8 TurboFan JIT on idiomatic modern JS `for..of` scripts with 100% soundness.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AM, 39/39 PASS): `for..of` (SIMD sum over U8/F32/I32 + nested loops with `continue`/`break`) and object/array destructuring (`const { x, y: yy, z } = pt; const [a0, a1] = a; const [t0, t1] = [...]`) compile to Safe==Fast byte-identical `.wasm` & `opt -passes=verify`/`clang -O3` LLVM native matching V8 & Tier 0 bit-for-bit, while rejecting all 4 negative guards (OOB/rest/default/missing-key). Benchmark (n=15, zero annotations): `forOfU8_sum16K` (611B .wasm) = 1.62us (**76.73x faster than Node V8 JIT** 124.51us & **427,489x vs Tier 0 VM** 693.71ms); `forOfArray_sum4096` (408B .wasm, plain JS Array!) = 2.69us (**9.93x faster than Node V8 JIT** 26.73us & **10,382x vs Tier 0 VM** 27.96ms).",
  },
  exocompSdkProfileAndReadmeRefresh: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `sandbox.profile(code, opts?)` and `pool.profile(code, opts?)` to src/sdk.ts (completing 4-surface profile parity across CLI, MCP, HTTP serve, and SDK) and refreshing README.md with all latest verified milestones (80-program 4-way TS corpus, 57+ test suites, 141+ SIMD patterns, SROA/arrow/dense-array AOT, isolate pool, 12 MCP tools, 14 HTTP routes) improves developer & agent ergonomics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/sdk.test.ts (2/2 PASS): verified `sandbox.profile()` (profiling `for..of` SIMD script -> `tier1.eligible=true`, `tier1.simd=true`, `value=512`) and `pool.profile()` (profiling SROA + destructuring script -> `tier1.eligible=true`, `value=42`), plus refreshed README.md with all verified Cycles 41–47 milestones.",
  },
  phase5AotArrayReduceSimdAndForOfExtrema: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Lowering static local TypedArray and dense numeric JS array `.reduce((acc, x) => <acc+x | acc+x*x | Math.max(acc,x) | Math.min(acc,x) | acc*x>, init)` calls across src/aot/guard.verin, wasm_aot.verin (with 128-bit WASM SIMD acceleration for sum/sumSq/max/min), and llvm_aot.verin, plus extending `matchForOfSimd` to accelerate `for (const v of arr)` sum-of-squares (`s += v * v`) and extrema (`m = Math.max(m, v)` / `if (v > m) m = v`) unlocks 10x–100x speedups over Node v22 V8 TurboFan JIT on idiomatic functional JS reductions with 100% IEEE-754 soundness.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AN, 40/40 PASS): static `.reduce()` (sum/sumSq/max/min/prod across U8/I32/F32/F64/dense-Array/empty-Array + nested/chained reduces) and extended `for..of` SIMD (sumSq, Math.max/min, NaN-skipping branch pmax/pmin) compile cleanly to Safe==Fast byte-identical `.wasm` & `opt -passes=verify`/`clang -O3` LLVM native matching V8 & Tier 0 bit-for-bit (also added Tier 0 `TypedArray.prototype.{reduce,forEach,find,findIndex,some,every}` parity), while rejecting all 5 negative soundness guards. Benchmark (n=15, warmup=3, zero annotations): `reduceU8_max16K_simd` (703B .wasm) = 1.09us (**314.93x faster than Node V8 JIT** 344.50us & **195,698x vs Tier 0 VM** 214.07ms); `reduceU8_sum16K_simd` (603B .wasm) = 1.63us (**185.88x faster than V8 JIT** 302.76us & **487,281x vs Tier 0 VM** 793.69ms); `reduceArray_sumSq4096` (449B .wasm, plain JS Array!) = 2.72us (**6.98x faster than V8 JIT** 19.02us & **7,726x vs Tier 0 VM** 21.03ms); `forOfF32_pmax4096` (484B .wasm) = 14.28us (**3.84x faster than V8 JIT** 54.81us & **3,762x vs Tier 0 VM** 53.72ms).",
  },
  expandedTsCorpus90RealWorldPrograms: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding test/corpus/ from 80 to 90 standalone real-world TypeScript programs (Fenwick BIT tree, A* grid pathfinder, interval sweep merge, SemVer comparator, JSON Schema validator, consistent hash ring, shunting-yard expression evaluator, token-bucket rate limiter, Merkle tree proof verifier, and DFA automaton) verified 100% 4-way (Safe WASM == Fast WASM == LLVM Native == Node.js V8) strengthens real-world TS/JS differential test coverage with zero runtime regression.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "test/corpus.test.ts PASS: 90/90 standalone .ts programs (including new 81_fenwick_bit_tree.ts through 90_finite_automaton_dfa.ts) PASSED 100% 4-way differential parity (Safe WASM == Fast WASM == LLVM Native == Node.js V8).",
  },
  phase5AotArrayIndexOfIncludesEverySomeSimd: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Lowering static local TypedArray and dense numeric JS array `.indexOf(target)`, `.includes(target)` (SameValueZero NaN-exact), `.some(x => x <cmp> rhs)`, and `.every(x => x <cmp> rhs)` across src/aot/guard.verin, wasm_aot.verin (with 32-byte/iter early-exit 128-bit WASM SIMD using `i8x16`/`i32x4`/`f32x4`/`f64x2` comparisons + bitmask + `i32.ctz`), and llvm_aot.verin — plus Tier 0 TypedArray `.indexOf`/`.includes` parity — unlocks 10x–200x speedups over Node v22 V8 TurboFan JIT on idiomatic JS array searches and guard predicates with 100% IEEE-754 soundness.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AO, 41/41 PASS): `.indexOf`, `.includes` (SameValueZero NaN-exact), `.some`, and `.every` across U8/I32/F32/F64/dense-Array/empty-Array (odd tails, flipped cmp, out-of-range targets, NaN edge cases) compile cleanly to Safe==Fast byte-identical `.wasm` & `opt -passes=verify`/`clang -O3` LLVM native matching V8 & Tier 0 bit-for-bit (with Tier 0 `TypedArray.prototype.{indexOf,includes}` parity), while rejecting all 6 negative soundness guards (direct boolean return, 2-arg indexOf, self-ref/impure predicate). Benchmark (n=15, warmup=3, zero annotations): `everyU8_ascii16K` (547B .wasm) = 1.90us (**142.83x faster than Node V8 JIT** 270.77us & **405,938x vs Tier 0 VM** 769.57ms); `someF32_thresh4096` (573B .wasm) = 1.58us (**50.41x faster than V8 JIT** 79.88us & **24,278x vs Tier 0 VM** 38.47ms); `indexOfU8_16K` (562B .wasm) = 1.60us (**34.83x faster than V8 JIT** 55.87us & **73,415x vs Tier 0 VM** 117.76ms); `everyPlainArray_4096` (352B .wasm, plain JS Array!) = 3.40us (**4.70x faster than V8 JIT** 15.98us & **5,953x vs Tier 0 VM** 20.25ms).",
  },
  exocompStdioProfileOpAnd5SurfaceParity: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `op: \"profile\"` to the CORE-style `exocomp --stdio` NDJSON protocol in bin/exocomp.ts completes 5-surface `profile` parity across CLI (`exocomp profile`), MCP (`exocomp_profile`), HTTP `serve` (`POST /profile`), Embedding SDK (`sandbox.profile()` / `pool.profile()`), and `--stdio` NDJSON (`op: \"profile\"`) with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts PASS (dxAxScore=100/100, benchP50=1.341ms): verified `--stdio` `{\"id\":\"p1\",\"op\":\"profile\",\"code\":\"...a.indexOf(99)...\"}` returning `ok=true`, `value=42`, `tier1.eligible=true`, `tier1.simd=true`, and `tier0.fuelUsed>0` — completing full 5-surface `profile` parity.",
  },
  phase5AotMathRoundHypotAndNumberPredicates: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding 0-ULP IEEE-754-exact `Math.round(x)` (Sterbenz-exact ties-to-+Infinity incl. `-0.5 -> -0` and `0.5 - 2^-54 -> 0`), overflow-safe 2-arg `Math.hypot(a, b)`, `Number.isNaN`/`isFinite`/`isInteger`/`isSafeInteger` (plus global `isNaN`/`isFinite`), and `Number.{EPSILON,MAX_SAFE_INTEGER,MIN_SAFE_INTEGER,POSITIVE_INFINITY,NEGATIVE_INFINITY,NaN,MAX_VALUE,MIN_VALUE}` constants across src/aot/guard.verin, wasm_aot.verin, and llvm_aot.verin eliminates Tier 0 fallbacks on numeric rounding/validation/geometry loops and beats Node v22 V8 TurboFan JIT with 100% IEEE-754 soundness.",
    metric: "benchMs, dxAxScore, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts (Phase 5AP, 42/42 PASS): 0-ULP `Object.is`-exact `Math.round` across 20 IEEE-754 boundary values (`-0.5 -> -0`, `0.49999999999999994 -> 0`, `2^52+1`, `±Inf`, `NaN`), overflow-safe `Math.hypot` (`1e300`, `1e-300`, `(Inf, NaN) -> Inf`), `Number.isNaN`/`isFinite`/`isInteger`/`isSafeInteger` + global `isNaN`/`isFinite`, and all 8 `Number.*` constants compile cleanly to Safe==Fast byte-identical `.wasm` & `opt -passes=verify`/`clang -O3` LLVM native while rejecting direct boolean returns back to Tier 0. Benchmark (n=15, warmup=3, zero annotations): `mathHypot4096` (263B .wasm) = 28.52us (**6.72x faster than Node V8 JIT** 191.79us & **5,997x vs Tier 0 VM** 171.04ms); `mathRound4096` (247B .wasm) = 24.94us (**26,107x vs Tier 0 VM** 651.14ms); `numValidate4096` (227B .wasm) = 25.82us (**1,027x vs Tier 0 VM** 26.52ms).",
  },
  expandedTsCorpus100RealWorldPrograms: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Expanding test/corpus/ from 90 to the milestone 100 standalone real-world TypeScript programs (91..100: topological Kahn scheduler, Levenshtein edit distance, Bloom filter bitset, Runge-Kutta RK4 ODE solver, Huffman prefix coding, KMP substring search, Conway Game of Life step, JSON Patch RFC-6902 applier, SQL-like query planner/aggregator, and mini stack bytecode VM) verified 100% 4-way (Safe WASM == Fast WASM == LLVM Native == Node.js V8), plus refreshing README.md with verified Cycle 48–50 milestones strengthens coverage and documentation with zero runtime regression.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "test/corpus.test.ts PASS: **100/100** standalone .ts programs (including new 91_kahn_topological_sort.ts through 100_bytecode_stack_vm.ts) PASSED 100% 4-way differential parity (Safe WASM == Fast WASM == LLVM Native == Node.js V8), and README.md refreshed with all verified Cycle 48–50 milestones.",
  },
});

export function getExocompFactors(extra: Record<string, string | number | boolean> = {}) {
  return detectRuntimeFactors({
    runtime: "exocomp",
    verin: "0.9.0",
    ...extra,
  });
}

export function getExocompFlags(
  overrides?: string,
  extraFactors?: Record<string, string | number | boolean>,
) {
  return resolveBets(
    BETS,
    undefined,
    overrides ?? process.env.EXOCOMP_BETS,
    getExocompFactors(extraFactors),
  );
}
