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
