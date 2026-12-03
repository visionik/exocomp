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
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Eliminating per-call self-binding closure allocations on methods/named-fns, gating OP_RETURN upvalue scan on fnHasCaptured, pre-interning Proxy trap keys in ROM, and outlining sync builtins out of vm.execute will cut benchMs >40% and compileMs >15% while preserving 100% 4-way parity.",
    metric: "benchMs, p95EvalUs, compileMs",
    evidence:
      "paired n=15 (warmup=1, alpha=0.05): benchMs 183.2->94.6ms (-48.3%, 95% CI [-95.7,-81.4]ms, p<0.0001; Fast WASM -49.8%, Native -44.8%), p95EvalUs -70.2%, proxyTraps 104.5->12.4ms (8.4x), compileMs 65.4->54.8s (-16.2%), parity 100%.",
  },
  exocompCliAndStdio: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Shipping a zero-build exocomp CLI (eval, run, check with SPEC 5.2 static tool manifest + AX error hints, and CORE-style --stdio NDJSON protocol) raises dxAxScore from 0 to >=90 with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts 7/7 checks PASS: dxAxScore 0->100/100 (eval, run, check+static tool manifest, AX hints, content-addressed cache, --stdio NDJSON), parity 100%.",
  },
  vmSmiFastOpsAndLazyLine: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding Smi fast paths on MUL/MOD/bitwise/branch ops, caching active frame scalars (fid/base/cOff), computing curLine lazily on fault, collapsing fuel/fuelUsed, and skipping redundant arg register zeroing in OP_CALL will cut arithLoop & fibRec >20% and overall benchMs >15%.",
    metric: "benchMs, p95EvalUs",
    evidence:
      "paired n=15 (warmup=1, alpha=0.05) vs Cycle 1: benchMs 94.6->74.2ms (-21.5%, 95% CI [-27.5,-13.3]ms, p=0.000024; Fast WASM -22.1%, Native -20.4%), p95EvalUs -43.3%, arithLoop -39%, fibRec -22%, compileMs -0.4%, parity 100%.",
  },
  polymorphicIc4Slot: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Upgrading IcTable from 1-slot monomorphic IC to an unrolled 4-slot Polymorphic Inline Cache (PIC) inlined in OP_GET_PROP_IC + guarding accessor walks on a.accCount > 0 eliminates shape-tree walks and struct returns on polymorphic sites.",
    metric: "benchMs, polyShapes",
    evidence:
      "paired n=15 (warmup=1, alpha=0.05) vs Cycle 2A: benchMs 74.2->69.3ms (-6.7%, 95% CI [-6.9,-3.0]ms, p=0.000071; Fast WASM -5.5%, Native -9.2%), polyShapes -21.7%, compileMs -6.0%, parity 100%.",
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
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding verified Phase 4 superinstructions (ADD_SMI, MUL_SMI, LT_SMI, LE_SMI, INC_SMI in 0x3A..0x3E), direct local-register operand addressing (eliminating redundant MOV temp, local instructions in ir.verin), and outlining cold opcodes (INSTANCEOF/ITER_INIT/NEW_CLASS) out of vm.execute will cut bytecode dispatch count 35-45% and reduce benchMs >12% across Fast WASM & LLVM Native.",
    metric: "benchMs, p95EvalUs",
    evidence:
      "paired n=15 (warmup=1, alpha=0.05) vs Cycle 2: benchMs 69.3->59.4ms (-14.3%, 95% CI [-11.1,-8.7]ms, p<0.0001; Fast WASM -14.4%, Native -14.0%), p95EvalUs -19.9%, arithLoop 16.5->10.0ms (-39%), compileMs 53.0s, parity 100%.",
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
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding comprehensive 4-way Phase 2 differential tests (including catastrophic ReDoS linear NFA verification) and a 32-file real-world standalone .ts corpus under test/corpus/ guarantees broad TypeScript compatibility and catches spec bugs with zero runtime regression.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "test/phase2.test.ts (4-way + ReDoS (a+)+b x35 21.3ms across 3 engines) and test/corpus.test.ts (32/32 standalone .ts files 4-way parity Safe==Fast==Native==V8) PASS 100%; uncovered & fixed 5 spec bugs (encodeURIComponent %20, String.indexOf fromIndex, arbitrary-depth super, for(let) upval close, insertion-order RFC-8259 JSON.parse); benchMs 59.4ms.",
  },
  vmCmpJmpAndShiftSmiFusion: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding verified SHR_SMI/BOR_SMI/BAND_SMI/LE_SMI_JMP_FALSE superinstructions (0x3F..0x42) and recursive side-effect-free local forwarding in ir.verin will shrink arithLoop body from 13->10 insts and fibRec from 15->14 insts, cutting benchMs across Fast WASM & LLVM Native.",
    metric: "benchMs, p95EvalUs",
    evidence:
      "paired n=15 (warmup=1, alpha=0.05) vs Cycle 3: benchMs 59.4->57.7ms (-2.9%, 95% CI [-3.02,-0.46]ms, paired p=0.0113; Fast WASM -3.8%, Native -1.0%), arithLoop 10.0->8.4ms (-16.1%), fibRec 12.0->10.7ms (-10.5%), compileMs -1.4%, parity 100%.",
  },
  phase3AsyncGenAndToolBatch: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing Phase 3 flat heap state-machine async/await, function* generators, Promise microtask queue, and SPEC 5.3.2 parallel Promise.all host tool batching delivers full AI Agent Code Mode across all 3 engines with zero regression on sync benchmarks.",
    metric: "parityPassRate, dxAxScore",
    evidence:
      "test/phase3.test.ts 3/3 PASS across Safe WASM, Fast WASM, LLVM Native: async/await, Promises (then/catch/finally/new Promise/all/race/allSettled), bidirectional generators, parallel Promise.all tool batching. Sync bench non-inferior (59.4->59.9ms, Fast +0.1%, p=0.65), parity 100%.",
  },
  phase3BinarySnapshotAndStdioSession: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing SPEC Section 12 Binary Snapshots (EXOC magic, ROM SHA-256, trailing SHA-256 integrity check) plus --stdio multi-turn Code Mode session ops (spawn/resume/snapshot/restore) enables durable agent suspend/resume with tamper rejection.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/phase3.test.ts PASS: bit-identical EXOC v1 binary snapshots across Safe & Fast WASM, 1-bit tamper rejected with SnapshotCorrupted (SHA-256), cross-process --stdio spawn->snapshot->restore->resume completes cleanly, caps: none.",
  },
  phase5TsGuidedWasmAndLlvmAot: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Implementing Phase 5 TypeScript-guided AOT (src/aot/guard.verin, src/aot/wasm_aot.verin, src/aot/llvm_aot.verin) emits valid WebAssembly binaries and LLVM IR from Type Sidecar numeric functions with sound Tier 0 fallback, achieving >50x speedup on typed numeric TS kernels while preserving 100% bit-exact parity.",
    metric: "benchMs, parityPassRate",
    evidence:
      "test/phase5-aot.test.ts 3/3 PASS: pure-Verin WASM 1.0 AOT emits 504B .wasm (byte-identical Safe==Fast) achieving 549x-612x speedup over Tier 0 VM (67.1ms->0.12ms) with 100% V8/VM parity + sound Tier 0 fallback; LLVM IR passes opt -passes=verify & clang -O3 parity. Tier 0 sync bench non-inferior (paired n=15: 59.9->60.0ms, +0.2%, p=0.9200; Fast WASM -0.7%), parity 100%.",
  },
  differentialAstFuzzer200: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Building a seeded 200+ program differential AST fuzzer in test/fuzz.test.ts validates 100% 4-way parity (Safe == Fast == Native == V8) across randomized strict JS/TS control flow, arithmetic, bitwise, objects, arrays, closures, and exceptions.",
    metric: "parityPassRate",
    evidence:
      "test/fuzz.test.ts 210/210 seeded programs PASS 4-way (Safe == Fast == Native == V8). Caught & fixed 2 real IR compiler bugs in src/ir.verin: per-iteration loop body let/const upvalue closing (emitCloseLoopLocals) and short-circuit &&/||/?? local-register aliasing.",
  },
  exocompAotAndDiffCli: {
    status: "accretive",
    default: true,
    since: "2026-12-03",
    hypothesis:
      "Adding `exocomp aot <file.ts> [--target wasm|llvm] [--out ...]` and `exocomp diff <file.ts>` (Exocomp vs V8 parity & latency comparison) enhances DX/AX ergonomics with zero runtime regression.",
    metric: "dxAxScore, parityPassRate",
    evidence:
      "test/cli.test.ts PASS (dxAxScore=100/100): added exocomp aot (wasm/llvm + --out + WebAssembly.instantiate verified), exocomp diff (Exocomp vs V8 TS-stripped parity), and --stdio aot op.",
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
