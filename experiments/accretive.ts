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
