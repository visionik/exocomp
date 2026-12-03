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
export const BETS = defineBets({});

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
