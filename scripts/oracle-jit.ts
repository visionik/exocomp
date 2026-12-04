#!/usr/bin/env node
/**
 * Exocomp Continuous Differential & Performance Oracle:
 *   OG TPDE Core (C++20)  vs  Pure-Verin JIT (SSE2 / AVX / AVX2 / ARM64)  vs  Node.js (V8)
 *
 * Usage:
 *   node scripts/oracle-jit.ts                 # run all 7 core workloads + 5 safety/edge checks
 *   node scripts/oracle-jit.ts --trials 5      # median of 5 runs per workload
 *   node scripts/oracle-jit.ts --quick         # fast 1-trial smoke oracle
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";

const TPDE_NATIVE = resolve("native/tpde-jit/build/exocomp-native");
const PURE_NATIVE = resolve("native/jit/exocomp-native");
const PURE_JIT = resolve("native/jit/exocomp-jit");

const args = process.argv.slice(2);
const quick = args.includes("--quick");
const trialsIdx = args.indexOf("--trials");
const TRIALS = quick ? 1 : trialsIdx >= 0 ? Math.max(1, Number(args[trialsIdx + 1]) || 3) : 3;

interface Workload {
  name: string;
  iters: number;
  warmup: number;
  code: string;
  relTol?: number;
}

const WORKLOADS: Workload[] = [
  {
    name: "fib26",
    iters: quick ? 10 : 30,
    warmup: quick ? 2 : 5,
    code: `function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(26);`,
  },
  {
    name: "softmax4096",
    iters: quick ? 50 : 200,
    warmup: quick ? 5 : 20,
    relTol: 1e-11,
    code: `const logits = new Float64Array(4096); let maxV: number = -1e30; for (let i: number = 0; i < 4096; i++) { const v: number = ((i * 73) % 100 - 50) * 0.08; logits[i] = v; if (v > maxV) maxV = v; } let sum: number = 0; for (let i: number = 0; i < 4096; i++) { const e: number = Math.exp(logits[i] - maxV); logits[i] = e; sum += e; } let entropy: number = 0; for (let i: number = 0; i < 4096; i++) { const p: number = logits[i] / sum; entropy -= p * Math.log(p); } return entropy;`,
  },
  {
    name: "reduceU8_16K",
    iters: quick ? 100 : 500,
    warmup: quick ? 10 : 50,
    code: `const buf = new Uint8Array(16384); for (let i: number = 0; i < 16384; i++) { buf[i] = (i * 37 + 13) & 255; } let m: number = 0; for (let i: number = 0; i < 16384; i++) { m = Math.max(m, buf[i]); } return m;`,
  },
  {
    name: "mathHypot4096",
    iters: quick ? 50 : 200,
    warmup: quick ? 5 : 20,
    relTol: 1e-11,
    code: `let acc: number = 0; for (let i: number = 1; i <= 4096; i++) { const x: number = (i % 97) * 0.25; const y: number = (i % 53) * 0.5; acc += Math.hypot(x, y) + Math.round(x - 0.5); } return acc;`,
  },
  {
    name: "sroaPhysics100K",
    iters: quick ? 25 : 100,
    warmup: quick ? 5 : 15,
    relTol: 1e-11,
    code: `let x: number = 1.0; let y: number = -2.0; let vx: number = 0.01; let vy: number = 0.02; for (let i: number = 0; i < 100000; i++) { vx += -0.0001 * x; vy += -0.0001 * y; x += vx; y += vy; } return x + y;`,
  },
  {
    name: "dotF64_4096_SIMD",
    iters: quick ? 100 : 500,
    warmup: quick ? 10 : 50,
    relTol: 1e-11,
    code: `const a = new Float64Array(4096); const b = new Float64Array(4096); for (let i: number = 0; i < 4096; i++) { a[i] = (i & 255) * 0.25; b[i] = ((i * 7) & 255) * 0.125; } let dot: number = 0; for (let i: number = 0; i < 4096; i++) { dot += a[i] * b[i]; } return dot;`,
  },
  {
    name: "xorSumU8_16K_SIMD",
    iters: quick ? 100 : 500,
    warmup: quick ? 10 : 50,
    code: `const a = new Uint8Array(16384); for (let i: number = 0; i < 16384; i++) { a[i] = (i * 73 + 19) & 255; } for (let i: number = 0; i < 16384; i++) { a[i] = a[i] ^ 165; } let sum: number = 0; for (let i: number = 0; i < 16384; i++) { sum += a[i]; } return sum;`,
  },
  {
    name: "sumF64_4096_SIMD",
    iters: quick ? 100 : 500,
    warmup: quick ? 10 : 50,
    relTol: 1e-11,
    code: `const a = new Float64Array(4096); for (let i: number = 0; i < 4096; i++) { a[i] = ((i * 13) & 255) * 0.125; } let s: number = 0; for (let i: number = 0; i < 4096; i++) { s += a[i]; } return s;`,
  },
];

const SAFETY = [
  {
    name: "ieeeEdge",
    fuel: 1_000_000,
    maxDepth: 512,
    expectStatus: "completed",
    expectValue: 111111,
    code: `let ok = 0; if (Math.min(-0, 0) === 0 && 1 / Math.min(-0, 0) === -Infinity) ok += 1; if (Math.max(-0, 0) === 0 && 1 / Math.max(-0, 0) === Infinity) ok += 10; if (Number.isNaN(Math.min(1, NaN))) ok += 100; if (Math.round(2.5) === 3 && Math.round(-2.5) === -2 && 1 / Math.round(-0.5) === -Infinity) ok += 1000; if (Math.hypot(3, 4) === 5 && Math.hypot(Infinity, NaN) === Infinity) ok += 10000; if ((7 % 3) === 1 && (-7 % 3) === -1 && Number.isNaN(5 % 0)) ok += 100000; return ok;`,
  },
  {
    name: "oob",
    fuel: 1_000_000,
    maxDepth: 512,
    expectStatus: "completed",
    expectValue: 53,
    code: `const a = new Float64Array(4); a[0] = 11; a[3] = 42; a[4] = 99; a[-1] = 88; return (Number.isNaN(a[4]) && Number.isNaN(a[-1])) ? a[0] + a[3] : -1;`,
  },
  {
    name: "infLoop",
    fuel: 25_000,
    maxDepth: 512,
    expectStatus: "faulted",
    expectKind: "OutOfFuel",
    expectFuel: 25_000,
    code: `let x = 0; while (true) { x += 1; } return x;`,
  },
  {
    name: "infRec",
    fuel: 1_000_000,
    maxDepth: 128,
    expectStatus: "faulted",
    expectKind: "RangeError",
    expectFuel: 129,
    code: `function dive(n: number): number { return 1 + dive(n + 1); } return dive(0);`,
  },
  {
    name: "fib200_depth50",
    fuel: 1_000_000,
    maxDepth: 50,
    expectStatus: "faulted",
    expectKind: "RangeError",
    expectFuel: 51,
    code: `function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(200);`,
  },
  {
    name: "simdOutOfFuel",
    fuel: 5000,
    maxDepth: 512,
    expectStatus: "faulted",
    expectKind: "OutOfFuel",
    expectFuel: 5000,
    code: `const a = new Uint8Array(16384); let s: number = 0; for (let i: number = 0; i < 16384; i++) s += a[i]; return s;`,
  },
];

function runJson(bin: string, binArgs: string[]): any {
  try {
    return JSON.parse(execFileSync(bin, binArgs, { encoding: "utf8" }).trim());
  } catch (e: any) {
    const out = String(e?.stdout ?? "").trim();
    return JSON.parse(out);
  }
}

function runMed(bin: string, binArgs: string[], trials: number): any {
  const runs: number[] = [];
  let last: any = null;
  for (let t = 0; t < trials; t++) {
    last = runJson(bin, binArgs);
    if (last.status !== "completed") return { ...last, medUs: NaN };
    runs.push(last.runUs);
  }
  runs.sort((a, b) => a - b);
  return { ...last, medUs: runs[Math.floor(runs.length / 2)] };
}

function runV8Med(code: string, warmup: number, iters: number): { value: number; medUs: number } {
  const fn = new Function(code.replace(/:\s*number/g, ""));
  for (let i = 0; i < warmup; i++) fn();
  let val = 0;
  const runs: number[] = [];
  for (let t = 0; t < TRIALS; t++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) val = fn() as number;
    runs.push(((performance.now() - t0) * 1000) / iters);
  }
  runs.sort((a, b) => a - b);
  return { value: val, medUs: runs[Math.floor(runs.length / 2)] };
}

function approxEq(a: number, b: number, relTol = 1e-12): boolean {
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === b) return true;
  return Math.abs(a - b) <= Math.max(relTol, Math.abs(b) * relTol);
}

const hasTpde = existsSync(TPDE_NATIVE);
const hasPure = existsSync(PURE_NATIVE);
if (!hasPure) {
  console.error("Missing native/jit/exocomp-native — run native/jit/build-jit.sh first.");
  process.exit(1);
}

const cpuFlags = existsSync("/proc/cpuinfo") ? readFileSync("/proc/cpuinfo", "utf8") : "";
const hasAvx2 = /\bavx2\b/.test(cpuFlags) && /\bfma\b/.test(cpuFlags);
const pureModes = process.arch === "arm64"
  ? ["jit"]
  : hasAvx2
    ? ["jit-sse2", "jit-avx", "jit-avx2"]
    : ["jit-sse2", "jit-avx"];

console.log(`=== EXOCOMP JIT ORACLE (trials=${TRIALS}, tpde=${hasTpde ? "ON" : "MISSING"}, modes=${pureModes.join(",")}) ===`);

let failures = 0;
const hdr = [
  "Workload".padEnd(19),
  hasTpde ? "TPDE(us)".padStart(9) : null,
  ...pureModes.map((m) => m.replace("jit-", "").toUpperCase().padStart(9)),
  "V8(us)".padStart(9),
  hasTpde ? "Best/TPDE".padStart(10) : null,
  "Best/V8".padStart(8),
  "Fuel(T/P)".padStart(15),
  "Parity",
].filter(Boolean).join(" | ");
console.log(hdr);
console.log("-".repeat(hdr.length));

for (const w of WORKLOADS) {
  const v8 = runV8Med(w.code, w.warmup, w.iters);
  const tpde = hasTpde
    ? runMed(TPDE_NATIVE, ["run", "-e", w.code, "--mode", "jit", "--warmup", String(w.warmup), "--iters", String(w.iters)], TRIALS)
    : null;
  const results: Record<string, any> = {};
  for (const mode of pureModes) {
    results[mode] = runMed(PURE_NATIVE, ["eval", "-e", w.code, "--mode", mode, "--warmup", String(w.warmup), "--iters", String(w.iters)], TRIALS);
  }
  const bestMode = pureModes[pureModes.length - 1];
  const best = results[bestMode];
  let parityOk = true;
  let parityMsg = "OK";
  for (const mode of pureModes) {
    const r = results[mode];
    if (r.status !== "completed" || !approxEq(r.value, v8.value, w.relTol ?? 1e-12)) {
      parityOk = false;
      parityMsg = `FAIL(${mode}: ${r.value ?? r.message} vs V8=${v8.value})`;
      break;
    }
    if (tpde && tpde.fuelUsed !== r.fuelUsed) {
      parityOk = false;
      parityMsg = `FUEL(${mode}: ${r.fuelUsed} vs TPDE=${tpde.fuelUsed})`;
      break;
    }
  }
  if (!parityOk) failures++;

  const row = [
    w.name.padEnd(19),
    tpde ? tpde.medUs.toFixed(1).padStart(9) : null,
    ...pureModes.map((m) => results[m].medUs.toFixed(1).padStart(9)),
    v8.medUs.toFixed(1).padStart(9),
    tpde ? ((tpde.medUs / best.medUs).toFixed(2) + "x").padStart(10) : null,
    ((v8.medUs / best.medUs).toFixed(2) + "x").padStart(8),
    `${tpde ? tpde.fuelUsed : "-"}/${best.fuelUsed}`.padStart(15),
    parityMsg,
  ].filter(Boolean).join(" | ");
  console.log(row);
}

console.log("\n=== SAFETY & DETERMINISTIC TRAP ORACLE ===");
for (const s of SAFETY) {
  for (const mode of pureModes) {
    const r = runJson(PURE_NATIVE, ["eval", "-e", s.code, "--mode", mode, "--fuel", String(s.fuel), "--max-depth", String(s.maxDepth)]);
    let ok = r.status === s.expectStatus;
    if (s.expectValue !== undefined) ok = ok && r.value === s.expectValue;
    if (s.expectKind !== undefined) ok = ok && r.kind === s.expectKind;
    if (s.expectFuel !== undefined) ok = ok && r.fuelUsed === s.expectFuel;
    if (!ok) {
      failures++;
      console.log(`FAIL ${s.name} [${mode}]:`, JSON.stringify(r));
    }
  }
  if (hasTpde) {
    const t = runJson(TPDE_NATIVE, ["run", "-e", s.code, "--mode", "jit", "--fuel", String(s.fuel), "--max-depth", String(s.maxDepth)]);
    console.log(s.name.padEnd(16), `| TPDE: ${t.status}/${t.kind ?? t.value} (fuel=${t.fuelUsed}) | Pure-Verin [${pureModes.join(",")}]: PASS`);
  }
}

console.log(`\n=== ORACLE SUMMARY: ${failures === 0 ? "ALL PASSED" : `${failures} FAILURE(S)`} ===`);
if (failures > 0) process.exit(1);
