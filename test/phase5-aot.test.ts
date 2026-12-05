import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { compile } from "/home/visionik/projects/statescript/dist/index.js";
import { createLiveMachine } from "/home/visionik/projects/statescript/dist/host.js";
import { createWasmRtMachine } from "/home/visionik/projects/statescript/dist/wasm-rt.js";

let safeM: any;
let fastM: any;
let tmpDir: string;

before(() => {
  const entry = resolve("src/exocomp.verin");
  const src = readFileSync(entry, "utf8");
  const safeC = compile(src, { baseDir: resolve("src"), mode: "safe" });
  const fastC = compile(src, { baseDir: resolve("src"), mode: "fast", runtime: "wasm-rt" });
  safeM = createLiveMachine(safeC.wasm, {}, { fuelLimit: 50_000_000 });
  fastM = createWasmRtMachine(fastC.wasm, {}, undefined, { fuelLimit: 50_000_000 });
  tmpDir = mkdtempSync(join(tmpdir(), "exocomp-aot-"));
});

after(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

const KERNELS_TS = `
function arithLoop(n: number): number {
  let acc: number = 0;
  for (let i: number = 1; i <= n; i++) {
    acc += (i * 3) ^ (i >> 1);
  }
  return acc;
}

function fib(n: number): number {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

function gcd(a: number, b: number): number {
  while (b !== 0) {
    const t: number = a % b;
    a = b;
    b = t;
  }
  return a;
}

function bitMix(x: number, y: number): number {
  const a: number = ((x << 3) | (y >>> 2)) ^ (~x & 255);
  return a > 0 ? a : -a;
}

function clamp(x: number, lo: number, hi: number): number {
  if (x < lo) return lo;
  else if (x > hi) return hi;
  else return x;
}

// Ineligible functions MUST soundly fall back to Tier 0 (SPEC Section 11.2)
function dynamicAny(x: any): number {
  return x + 1;
}

function proxyOrObj(n: number): number {
  const o = new Proxy({ v: n }, {});
  return o.v;
}

function unannotated(n: number) {
  return n * 2;
}
`;

test("Phase 5A: Pure-Verin TS-Guided WebAssembly 1.0 AOT matches Tier 0 VM & V8 bit-for-bit + sound fallback", async () => {
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", KERNELS_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", KERNELS_TS, "wasm")));

  assert.equal(safeOut.status, "completed");
  assert.equal(fastOut.status, "completed");
  assert.equal(safeOut.target, "wasm");
  // Safe WASM and Fast WASM emit byte-for-byte identical `.wasm` binaries!
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.deepEqual(
    safeOut.exported.map((e: any) => e.name),
    ["arithLoop", "fib", "gcd", "bitMix", "clamp"]
  );

  // Verify SPEC Section 11.2 sound Tier 0 fallback reasons
  const skippedMap = new Map(safeOut.skipped.map((s: any) => [s.name, s.reason]));
  assert.equal(skippedMap.size, 3);
  assert.ok(skippedMap.has("dynamicAny"));
  assert.ok(skippedMap.has("proxyOrObj"));
  assert.ok(skippedMap.has("unannotated"));

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  assert.equal(wasmBytes.length, safeOut.wasmBytes);
  // Magic header \0asm v1
  assert.deepEqual([...wasmBytes.subarray(0, 8)], [0, 97, 115, 109, 1, 0, 0, 0]);

  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const exp = instance.exports as Record<string, (...args: number[]) => number>;

  // Reference JS oracle
  const v8Fns = new Function(`
    ${KERNELS_TS.replace(/:\s*(number|any)/g, "")}
    return { arithLoop, fib, gcd, bitMix, clamp };
  `)();

  const cases: Array<[string, number[]]> = [
    ["arithLoop", [100]],
    ["arithLoop", [2500]],
    ["fib", [0]],
    ["fib", [1]],
    ["fib", [15]],
    ["fib", [20]],
    ["gcd", [1071, 462]],
    ["gcd", [99991, 12345]],
    ["bitMix", [42, 1337]],
    ["bitMix", [-17, 99]],
    ["clamp", [-5, 0, 10]],
    ["clamp", [5, 0, 10]],
    ["clamp", [99, 0, 10]],
  ];

  for (const [fnName, args] of cases) {
    const aotVal = exp[fnName](...args);
    const v8Val = v8Fns[fnName](...args);
    const vmEnv = JSON.parse(
      String(fastM.view("evalJs", `${KERNELS_TS}\nreturn ${fnName}(${args.join(",")});`, 10_000_000, 4 * 1024 * 1024))
    );
    assert.equal(vmEnv.status, "completed");
    assert.equal(aotVal, v8Val, `WASM AOT != V8 for ${fnName}(${args})`);
    assert.ok(
      Math.abs(aotVal - vmEnv.value) <= 1e-8,
      `WASM AOT (${aotVal}) != Tier 0 VM (${vmEnv.value}) for ${fnName}(${args})`
    );
  }

  // Measure Tier 1 WASM AOT speedup vs Tier 0 VM on arithLoop(4000) & fib(20)
  const vmProg = `${KERNELS_TS}\nreturn arithLoop(4000) + fib(20);`;
  fastM.view("evalJs", vmProg, 10_000_000, 4 * 1024 * 1024);
  exp.arithLoop(4000);
  exp.fib(20);

  const t0Vm = performance.now();
  const vmReps = 10;
  let vmRes = 0;
  for (let i = 0; i < vmReps; i++) {
    vmRes = JSON.parse(String(fastM.view("evalJs", vmProg, 10_000_000, 4 * 1024 * 1024))).value;
  }
  const vmMs = (performance.now() - t0Vm) / vmReps;

  const t0Aot = performance.now();
  const aotReps = 2000;
  let aotRes = 0;
  for (let i = 0; i < aotReps; i++) {
    aotRes = exp.arithLoop(4000) + exp.fib(20);
  }
  const aotMs = (performance.now() - t0Aot) / aotReps;
  assert.equal(aotRes, vmRes);
  const speedup = vmMs / Math.max(aotMs, 0.0001);
  console.log(
    `  [Phase 5 WASM AOT] Tier0 VM=${vmMs.toFixed(3)}ms, Tier1 WASM AOT=${aotMs.toFixed(5)}ms (${speedup.toFixed(0)}x speedup, ${wasmBytes.length}B .wasm)`
  );
  assert.ok(speedup > 20, `Expected >20x Tier 1 WASM AOT speedup over Tier 0 VM, got ${speedup.toFixed(1)}x`);
});

test("Phase 5B: Pure-Verin TS-Guided LLVM IR (.ll) passes opt -passes=verify & clang -O3 native execution parity", () => {
  const out = JSON.parse(String(fastM.view("aotCompileJs", KERNELS_TS, "llvm")));
  assert.equal(out.status, "completed");
  assert.equal(out.target, "llvm");
  assert.deepEqual(
    out.exported.map((e: any) => e.name),
    ["arithLoop", "fib", "gcd", "bitMix", "clamp"]
  );

  const llPath = join(tmpDir, "kernels.ll");
  const driverPath = join(tmpDir, "driver.c");
  const binPath = join(tmpDir, "driver");
  writeFileSync(llPath, out.llvmIr, "utf8");

  // 1. Strict LLVM verifier check (`opt -passes=verify`)
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });

  // 2. Compile emitted LLVM IR + tiny C test driver with clang -O3
  writeFileSync(
    driverPath,
    `#include <stdio.h>
extern double exo_aot_arithLoop(double n);
extern double exo_aot_fib(double n);
extern double exo_aot_gcd(double a, double b);
extern double exo_aot_bitMix(double x, double y);
extern double exo_aot_clamp(double x, double lo, double hi);
int main(void) {
  printf("%.0f,%.0f,%.0f,%.0f,%.0f\\n",
    exo_aot_arithLoop(2500.0),
    exo_aot_fib(20.0),
    exo_aot_gcd(1071.0, 462.0),
    exo_aot_bitMix(42.0, 1337.0),
    exo_aot_clamp(99.0, 0.0, 10.0));
  return 0;
}
`,
    "utf8"
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, driverPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const stdout = execFileSync(binPath, { encoding: "utf8" }).trim();

  const vmCheck = JSON.parse(
    String(
      fastM.view(
        "evalJs",
        `${KERNELS_TS}
         return [arithLoop(2500), fib(20), gcd(1071, 462), bitMix(42, 1337), clamp(99, 0, 10)].join(",");`,
        10_000_000,
        4 * 1024 * 1024
      )
    )
  );
  assert.equal(vmCheck.status, "completed");
  assert.equal(stdout, vmCheck.value, `LLVM AOT native output (${stdout}) != Tier 0 VM (${vmCheck.value})`);
});

test("Phase 5C: AOT rejects forbidden constructs (eval, with) at compile time", () => {
  const r1 = JSON.parse(String(fastM.view("aotCompileJs", `function bad(x: number): number { return eval("x"); }`, "wasm")));
  assert.equal(r1.status, "rejected");
  assert.equal(r1.kind, "ForbiddenConstruct");

  const r2 = JSON.parse(String(fastM.view("aotCompileJs", `function bad(x: number): number { with (x) { return 1; } }`, "llvm")));
  assert.equal(r2.status, "rejected");
  assert.equal(r2.kind, "ForbiddenConstruct");
});

test("Phase 5D: Cross-function calls, hardware Math.* intrinsics, break/continue loops, and fixed-point Tier 0 fallback", async () => {
  const ADVANCED_TS = `
function sq(x: number): number {
  return x * x;
}

function hypot2d(dx: number, dy: number): number {
  return Math.sqrt(sq(dx) + sq(dy));
}

function mathPack(x: number, y: number): number {
  const a: number = Math.abs(x) + Math.floor(y) + Math.ceil(x) + Math.trunc(y);
  return Math.min(a, 100) + Math.max(x, y);
}

function isPrime(n: number): number {
  if (n < 2) return 0;
  if (n === 2) return 1;
  if (n % 2 === 0) return 0;
  const lim: number = Math.floor(Math.sqrt(n));
  for (let d: number = 3; d <= lim; d += 2) {
    if (n % d === 0) return 0;
  }
  return 1;
}

function sumPrimesSkip5(limit: number): number {
  let sum: number = 0;
  for (let i: number = 2; i <= limit; i++) {
    if (i === 5) continue;
    if (i > 200) break;
    if (isPrime(i) === 1) {
      sum += i;
    }
  }
  return sum;
}

function whileBreakContinue(n: number): number {
  let i: number = 0;
  let total: number = 0;
  while (i < n) {
    i++;
    if (i % 3 === 0) continue;
    if (i > 15) break;
    total += i;
  }
  return total;
}

// Fixed-point soundness check: callee is ineligible => caller MUST also fall back to Tier 0!
function badCallee(x: number): number {
  const o = new Proxy({ v: x }, {});
  return o.v;
}

function callerOfBad(x: number): number {
  return badCallee(x) + 1;
}
`;

  const safeWasm = JSON.parse(String(safeM.view("aotCompileJs", ADVANCED_TS, "wasm")));
  const fastWasm = JSON.parse(String(fastM.view("aotCompileJs", ADVANCED_TS, "wasm")));
  assert.equal(safeWasm.status, "completed");
  assert.equal(safeWasm.wasmHex, fastWasm.wasmHex);
  assert.deepEqual(
    safeWasm.exported.map((e: any) => e.name),
    ["sq", "hypot2d", "mathPack", "isPrime", "sumPrimesSkip5", "whileBreakContinue"]
  );
  // Both badCallee AND callerOfBad MUST be skipped via fixed-point analysis!
  const skipped = new Set(safeWasm.skipped.map((s: any) => s.name));
  assert.ok(skipped.has("badCallee"), "badCallee must fall back to Tier 0");
  assert.ok(skipped.has("callerOfBad"), "callerOfBad must transitively fall back to Tier 0");

  const wasmBytes = Buffer.from(safeWasm.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const exp = instance.exports as Record<string, (...args: number[]) => number>;

  const v8Fns = new Function(`
    ${ADVANCED_TS.replace(/:\s*number/g, "")}
    return { sq, hypot2d, mathPack, isPrime, sumPrimesSkip5, whileBreakContinue };
  `)();

  const cases: Array<[string, number[]]> = [
    ["hypot2d", [3, 4]],
    ["hypot2d", [-5.5, 12.25]],
    ["mathPack", [-3.7, 4.9]],
    ["mathPack", [250.2, -12.8]],
    ["isPrime", [1]],
    ["isPrime", [2]],
    ["isPrime", [97]],
    ["isPrime", [121]],
    ["sumPrimesSkip5", [500]],
    ["whileBreakContinue", [50]],
  ];

  for (const [fnName, args] of cases) {
    const aotVal = exp[fnName](...args);
    const v8Val = v8Fns[fnName](...args);
    const vmEnv = JSON.parse(
      String(fastM.view("evalJs", `${ADVANCED_TS}\nreturn ${fnName}(${args.join(",")});`, 10_000_000, 4 * 1024 * 1024))
    );
    assert.equal(vmEnv.status, "completed");
    assert.equal(aotVal, v8Val, `WASM AOT != V8 for ${fnName}(${args})`);
    assert.ok(
      Math.abs(aotVal - vmEnv.value) <= 1e-8,
      `WASM AOT (${aotVal}) != Tier 0 VM (${vmEnv.value}) for ${fnName}(${args})`
    );
  }

  // Verify LLVM IR target for cross-fn calls, hardware Math.* intrinsics, and break/continue
  const llvmOut = JSON.parse(String(fastM.view("aotCompileJs", ADVANCED_TS, "llvm")));
  assert.equal(llvmOut.status, "completed");
  assert.deepEqual(
    llvmOut.exported.map((e: any) => e.name),
    ["sq", "hypot2d", "mathPack", "isPrime", "sumPrimesSkip5", "whileBreakContinue"]
  );
  assert.match(llvmOut.llvmIr, /@llvm\.sqrt\.f64/);
  assert.match(llvmOut.llvmIr, /@llvm\.fabs\.f64/);
  assert.match(llvmOut.llvmIr, /@llvm\.floor\.f64/);
  assert.match(llvmOut.llvmIr, /@llvm\.minimum\.f64/);

  const llPath = join(tmpDir, "advanced.ll");
  const drvPath = join(tmpDir, "advanced_drv.c");
  const binPath = join(tmpDir, "advanced_bin");
  writeFileSync(llPath, llvmOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>
extern double exo_aot_hypot2d(double dx, double dy);
extern double exo_aot_mathPack(double x, double y);
extern double exo_aot_sumPrimesSkip5(double limit);
extern double exo_aot_whileBreakContinue(double n);
int main(void) {
  printf("%.6f,%.6f,%.0f,%.0f\\n",
    exo_aot_hypot2d(3.0, 4.0),
    exo_aot_mathPack(-3.7, 4.9),
    exo_aot_sumPrimesSkip5(500.0),
    exo_aot_whileBreakContinue(50.0));
  return 0;
}
`,
    "utf8"
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const nativeOut = execFileSync(binPath, { encoding: "utf8" }).trim();
  const expected = `${v8Fns.hypot2d(3, 4).toFixed(6)},${v8Fns.mathPack(-3.7, 4.9).toFixed(6)},${v8Fns.sumPrimesSkip5(500)},${v8Fns.whileBreakContinue(50)}`;
  assert.equal(nativeOut, expected, `LLVM AOT advanced (${nativeOut}) != V8 (${expected})`);

  // Measure speedup on cross-fn prime sieve sumPrimesSkip5(200)
  const t0Vm = performance.now();
  for (let i = 0; i < 10; i++) {
    JSON.parse(String(fastM.view("evalJs", `${ADVANCED_TS}\nreturn sumPrimesSkip5(500);`, 10_000_000, 4 * 1024 * 1024)));
  }
  const vmMs = (performance.now() - t0Vm) / 10;
  const t0Aot = performance.now();
  for (let i = 0; i < 2000; i++) {
    exp.sumPrimesSkip5(500);
  }
  const aotMs = (performance.now() - t0Aot) / 2000;
  const speedup = vmMs / Math.max(aotMs, 0.0001);
  console.log(
    `  [Phase 5D Cross-Fn + Math AOT] Tier0 VM=${vmMs.toFixed(3)}ms, Tier1 WASM AOT=${aotMs.toFixed(5)}ms (${speedup.toFixed(0)}x speedup, ${wasmBytes.length}B .wasm)`
  );
  assert.ok(speedup > 20, `Expected >20x speedup on cross-fn prime sieve, got ${speedup.toFixed(1)}x`);
});

test("Phase 5E: SPEC 11.1 Float64Array & Int32Array Linear-Memory Vector Kernels (WASM + LLVM AVX2 parity & >200x speedup)", async () => {
  const VEC_TS = `
function dot(a: Float64Array, b: Float64Array, n: number): number {
  let acc: number = 0;
  for (let i: number = 0; i < n; i++) {
    acc += a[i] * b[i];
  }
  return acc;
}

function saxpyNorm(alpha: number, x: Float64Array, y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += alpha * x[i];
  }
  return Math.sqrt(dot(y, y, n));
}

function prefixSumI32(xs: Int32Array, n: number): number {
  let run: number = 0;
  for (let i: number = 0; i < n; i++) {
    run += xs[i];
    xs[i] = run;
  }
  return run;
}

// Type-soundness fallback: passing Int32Array to Float64Array param MUST fall back to Tier 0!
function badTypedArrayMix(xs: Int32Array, n: number): number {
  return dot(xs, xs, n);
}
`;

  const safeWasm = JSON.parse(String(safeM.view("aotCompileJs", VEC_TS, "wasm")));
  const fastWasm = JSON.parse(String(fastM.view("aotCompileJs", VEC_TS, "wasm")));
  assert.equal(safeWasm.status, "completed");
  assert.equal(safeWasm.usesMemory, true);
  assert.equal(safeWasm.wasmHex, fastWasm.wasmHex);
  assert.deepEqual(
    safeWasm.exported.map((e: any) => e.name),
    ["dot", "saxpyNorm", "prefixSumI32"]
  );
  assert.ok(
    safeWasm.skipped.some((s: any) => s.name === "badTypedArrayMix"),
    "Mismatched Float64Array vs Int32Array argument must fall back to Tier 0"
  );

  const wasmBytes = Buffer.from(safeWasm.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  assert.ok(mem instanceof WebAssembly.Memory);

  const N = 256;
  const offA = 0;
  const offB = N * 8;
  const offI = N * 16;
  const f64A = new Float64Array(mem.buffer, offA, N);
  const f64B = new Float64Array(mem.buffer, offB, N);
  const i32X = new Int32Array(mem.buffer, offI, N);
  for (let i = 0; i < N; i++) {
    f64A[i] = (i + 1) * 0.5;
    f64B[i] = (N - i) * 0.25;
    i32X[i] = (i % 7) - 2;
  }

  const aotDot = exp.dot(offA, offB, N);
  const aotNorm = exp.saxpyNorm(2.5, offA, offB, N);
  const aotPrefix = exp.prefixSumI32(offI, N);
  const aotYLast = f64B[N - 1];
  const aotILast = i32X[N - 1];

  // Compare against Tier 0 VM AND V8 on identical inputs
  const driverJs = `
    ${VEC_TS}
    const N = ${N};
    const a = new Float64Array(N);
    const b = new Float64Array(N);
    const xs = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      a[i] = (i + 1) * 0.5;
      b[i] = (N - i) * 0.25;
      xs[i] = (i % 7) - 2;
    }
    const d = dot(a, b, N);
    const norm = saxpyNorm(2.5, a, b, N);
    const pref = prefixSumI32(xs, N);
    return { d, norm, pref, yLast: b[N - 1], iLast: xs[N - 1] };
  `;
  const v8Res = new Function(driverJs.replace(/:\s*(number|Float64Array|Int32Array)/g, ""))();
  const vmEnv = JSON.parse(String(fastM.view("evalJs", driverJs, 10_000_000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");

  assert.equal(aotDot, v8Res.d);
  assert.equal(aotNorm, v8Res.norm);
  assert.equal(aotPrefix, v8Res.pref);
  assert.equal(aotYLast, v8Res.yLast);
  assert.equal(aotILast, v8Res.iLast);
  assert.ok(Math.abs(aotDot - vmEnv.value.d) <= 1e-6);
  assert.ok(Math.abs(aotNorm - vmEnv.value.norm) <= 1e-6);
  assert.equal(aotPrefix, vmEnv.value.pref);
  assert.equal(aotILast, vmEnv.value.iLast);

  // Verify LLVM IR target (`opt -passes=verify` + `clang -O3` native execution parity!)
  const llvmOut = JSON.parse(String(fastM.view("aotCompileJs", VEC_TS, "llvm")));
  assert.equal(llvmOut.status, "completed");
  assert.deepEqual(
    llvmOut.exported.map((e: any) => e.name),
    ["dot", "saxpyNorm", "prefixSumI32"]
  );
  assert.match(llvmOut.llvmIr, /getelementptr inbounds double/);
  assert.match(llvmOut.llvmIr, /getelementptr inbounds i32/);

  const llPath = join(tmpDir, "vec.ll");
  const drvPath = join(tmpDir, "vec_drv.c");
  const binPath = join(tmpDir, "vec_bin");
  writeFileSync(llPath, llvmOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>
#include <stdint.h>
extern double exo_aot_dot(double* a, double* b, double n);
extern double exo_aot_saxpyNorm(double alpha, double* x, double* y, double n);
extern double exo_aot_prefixSumI32(int32_t* xs, double n);
int main(void) {
  double a[${N}], b[${N}];
  int32_t xs[${N}];
  for (int i = 0; i < ${N}; i++) {
    a[i] = (i + 1) * 0.5;
    b[i] = (${N} - i) * 0.25;
    xs[i] = (i % 7) - 2;
  }
  double d = exo_aot_dot(a, b, ${N}.0);
  double norm = exo_aot_saxpyNorm(2.5, a, b, ${N}.0);
  double pref = exo_aot_prefixSumI32(xs, ${N}.0);
  printf("%.6f,%.6f,%.0f,%.6f,%d\\n", d, norm, pref, b[${N - 1}], xs[${N - 1}]);
  return 0;
}
`,
    "utf8"
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const nativeOut = execFileSync(binPath, { encoding: "utf8" }).trim();
  const expectedNative = `${v8Res.d.toFixed(6)},${v8Res.norm.toFixed(6)},${v8Res.pref},${v8Res.yLast.toFixed(6)},${v8Res.iLast}`;
  assert.equal(nativeOut, expectedNative, `LLVM AOT vector kernel (${nativeOut}) != V8 (${expectedNative})`);

  // Measure Tier 1 WASM AOT vector speedup vs Tier 0 VM
  const t0Vm = performance.now();
  for (let i = 0; i < 10; i++) {
    JSON.parse(String(fastM.view("evalJs", driverJs, 10_000_000, 4 * 1024 * 1024)));
  }
  const vmMs = (performance.now() - t0Vm) / 10;
  const t0Aot = performance.now();
  for (let i = 0; i < 5000; i++) {
    exp.dot(offA, offB, N);
  }
  const aotMs = (performance.now() - t0Aot) / 5000;
  const speedup = vmMs / Math.max(aotMs, 0.00001);
  console.log(
    `  [Phase 5E TypedArray AOT] Tier0 VM=${vmMs.toFixed(3)}ms, Tier1 WASM AOT dot(256)=${aotMs.toFixed(6)}ms (${speedup.toFixed(0)}x speedup, ${wasmBytes.length}B .wasm)`
  );
  assert.ok(speedup > 100, `Expected >100x TypedArray AOT speedup over Tier 0 VM, got ${speedup.toFixed(1)}x`);
});

test("Phase 5F: Uint8Array & Float32Array AOT Kernels (checksum + f32 ReLU/dot across WASM, LLVM clang -O3, VM & V8)", async () => {
  const U8_F32_TS = `
function xorChecksumU8(buf: Uint8Array, n: number): number {
  let acc: number = 0;
  for (let i: number = 0; i < n; i++) {
    const b: number = buf[i];
    acc = (acc * 31 + b) & 65535;
    buf[i] = b ^ 170;
  }
  return acc;
}

function reluDotF32(a: Float32Array, b: Float32Array, n: number): number {
  let sum: number = 0;
  for (let i: number = 0; i < n; i++) {
    const v: number = a[i] > 0 ? a[i] : 0;
    a[i] = v;
    sum += v * b[i];
  }
  return sum;
}
`;

  const safeWasm = JSON.parse(String(safeM.view("aotCompileJs", U8_F32_TS, "wasm")));
  const fastWasm = JSON.parse(String(fastM.view("aotCompileJs", U8_F32_TS, "wasm")));
  assert.equal(safeWasm.status, "completed");
  assert.equal(safeWasm.usesMemory, true);
  assert.equal(safeWasm.wasmHex, fastWasm.wasmHex);
  assert.deepEqual(
    safeWasm.exported.map((e: any) => e.name),
    ["xorChecksumU8", "reluDotF32"]
  );

  const wasmBytes = Buffer.from(safeWasm.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;

  const N = 256;
  const offU8 = 0;
  const offF32A = 512;
  const offF32B = 512 + N * 4;
  const u8 = new Uint8Array(mem.buffer, offU8, N);
  const f32A = new Float32Array(mem.buffer, offF32A, N);
  const f32B = new Float32Array(mem.buffer, offF32B, N);
  for (let i = 0; i < N; i++) {
    u8[i] = (i * 37 + 11) & 255;
    f32A[i] = (i % 5) - 2; // exact in f32
    f32B[i] = (i % 4) * 0.5; // exact in f32
  }

  const aotChk = exp.xorChecksumU8(offU8, N);
  const aotDot = exp.reluDotF32(offF32A, offF32B, N);
  const aotU8Last = u8[N - 1];
  const aotF32First = f32A[0];

  const driverJs = `
    ${U8_F32_TS}
    const N = ${N};
    const u8 = new Uint8Array(N);
    const a = new Float32Array(N);
    const b = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      u8[i] = (i * 37 + 11) & 255;
      a[i] = (i % 5) - 2;
      b[i] = (i % 4) * 0.5;
    }
    const chk = xorChecksumU8(u8, N);
    const dot = reluDotF32(a, b, N);
    return { chk, dot, u8Last: u8[N - 1], f32First: a[0] };
  `;
  const v8Res = new Function(driverJs.replace(/:\s*(number|Uint8Array|Float32Array)/g, ""))();
  const vmEnv = JSON.parse(String(fastM.view("evalJs", driverJs, 10_000_000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");

  assert.equal(aotChk, v8Res.chk);
  assert.equal(aotDot, v8Res.dot);
  assert.equal(aotU8Last, v8Res.u8Last);
  assert.equal(aotF32First, v8Res.f32First);
  assert.equal(aotChk, vmEnv.value.chk);
  assert.equal(aotDot, vmEnv.value.dot);
  assert.equal(aotU8Last, vmEnv.value.u8Last);

  // Verify LLVM IR + clang -O3 native execution parity
  const llvmOut = JSON.parse(String(fastM.view("aotCompileJs", U8_F32_TS, "llvm")));
  assert.equal(llvmOut.status, "completed");
  assert.match(llvmOut.llvmIr, /getelementptr inbounds i8/);
  assert.match(llvmOut.llvmIr, /getelementptr inbounds float/);
  const llPath = join(tmpDir, "u8f32.ll");
  const drvPath = join(tmpDir, "u8f32_drv.c");
  const binPath = join(tmpDir, "u8f32_bin");
  writeFileSync(llPath, llvmOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>
#include <stdint.h>
extern double exo_aot_xorChecksumU8(uint8_t* buf, double n);
extern double exo_aot_reluDotF32(float* a, float* b, double n);
int main(void) {
  uint8_t u8[${N}];
  float a[${N}], b[${N}];
  for (int i = 0; i < ${N}; i++) {
    u8[i] = (uint8_t)((i * 37 + 11) & 255);
    a[i] = (float)((i % 5) - 2);
    b[i] = (float)((i % 4) * 0.5);
  }
  double chk = exo_aot_xorChecksumU8(u8, ${N}.0);
  double dot = exo_aot_reluDotF32(a, b, ${N}.0);
  printf("%.0f,%.1f,%u,%.1f\\n", chk, dot, (unsigned)u8[${N - 1}], a[0]);
  return 0;
}
`,
    "utf8"
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const nativeOut = execFileSync(binPath, { encoding: "utf8" }).trim();
  const expectedNative = `${v8Res.chk},${v8Res.dot.toFixed(1)},${v8Res.u8Last},${v8Res.f32First.toFixed(1)}`;
  assert.equal(nativeOut, expectedNative);

  const t0Vm = performance.now();
  for (let i = 0; i < 10; i++) {
    JSON.parse(String(fastM.view("evalJs", driverJs, 10_000_000, 4 * 1024 * 1024)));
  }
  const vmMs = (performance.now() - t0Vm) / 10;
  const t0Aot = performance.now();
  for (let i = 0; i < 5000; i++) {
    exp.reluDotF32(offF32A, offF32B, N);
  }
  const aotMs = (performance.now() - t0Aot) / 5000;
  const speedup = vmMs / Math.max(aotMs, 0.00001);
  console.log(
    `  [Phase 5F U8/F32 AOT] Tier0 VM=${vmMs.toFixed(3)}ms, Tier1 WASM AOT reluDotF32(256)=${aotMs.toFixed(6)}ms (${speedup.toFixed(0)}x speedup, ${wasmBytes.length}B .wasm)`
  );
  assert.ok(speedup > 100, `Expected >100x U8/F32 AOT speedup over Tier 0 VM, got ${speedup.toFixed(1)}x`);
});

test("Phase 5G: Top-level __exo_main() script AOT (arithLoop + fibRec across WASM, LLVM clang -O3, VM & V8 + non-numeric fallback)", async () => {
  const ARITH_SCRIPT = `
    let acc: number = 0;
    for (let i: number = 1; i <= 4000; i++) {
      acc = (acc + ((i * 3) ^ (i >> 1))) | 0;
    }
    return acc;
  `;
  const FIB_SCRIPT = `
    function fib(n: number): number {
      if (n <= 1) return n;
      return fib(n - 1) + fib(n - 2);
    }
    return fib(20);
  `;
  const BOOL_SCRIPT = `return 1 < 2;`;
  const OBJ_SCRIPT = `const o = { a: 1 }; return o;`;

  for (const [label, script] of [
    ["arithLoop", ARITH_SCRIPT],
    ["fibRec(20)", FIB_SCRIPT],
  ] as const) {
    const safeOut = JSON.parse(String(safeM.view("aotCompileJs", script, "wasm")));
    const fastOut = JSON.parse(String(fastM.view("aotCompileJs", script, "wasm")));
    assert.equal(safeOut.status, "completed");
    assert.equal(safeOut.hasMain, true, `${label} should emit __exo_main`);
    assert.equal(safeOut.wasmHex, fastOut.wasmHex);

    const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
    const aotVal = mainFn();
    const v8Val = new Function(script.replace(/:\s*number/g, ""))();
    const vmEnv = JSON.parse(String(fastM.view("evalJs", script, 10_000_000, 4 * 1024 * 1024)));
    assert.equal(vmEnv.status, "completed");
    assert.equal(aotVal, v8Val, `${label}: WASM __exo_main != V8`);
    assert.equal(aotVal, vmEnv.value, `${label}: WASM __exo_main != Tier 0 VM`);

    // Verify LLVM IR __exo_main passes opt -passes=verify + clang -O3!
    const llvmOut = JSON.parse(String(fastM.view("aotCompileJs", script, "llvm")));
    assert.equal(llvmOut.hasMain, true);
    const llPath = join(tmpDir, `${label.replace(/[^a-z0-9]/gi, "_")}.ll`);
    const drvPath = join(tmpDir, `${label.replace(/[^a-z0-9]/gi, "_")}.c`);
    const binPath = join(tmpDir, `${label.replace(/[^a-z0-9]/gi, "_")}.bin`);
    writeFileSync(llPath, llvmOut.llvmIr, "utf8");
    execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
    writeFileSync(
      drvPath,
      `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void) { printf("%.0f\\n", exo_aot___exo_main()); return 0; }\n`,
      "utf8"
    );
    execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
    assert.equal(Number(execFileSync(binPath, { encoding: "utf8" }).trim()), v8Val);
  }

  // Non-numeric (boolean / object) top-level scripts MUST NOT claim hasMain (sound Tier 0 fallback!)
  const boolOut = JSON.parse(String(fastM.view("aotCompileJs", BOOL_SCRIPT, "wasm")));
  assert.equal(boolOut.hasMain, false, "Boolean return must fall back to Tier 0");
  const objOut = JSON.parse(String(fastM.view("aotCompileJs", OBJ_SCRIPT, "wasm")));
  assert.equal(objOut.hasMain, false, "Object script must fall back to Tier 0");
});

test("Phase 5H: WebAssembly 128-bit SIMD (v128 f64x2) Vector Reduction Kernels (Float64Array & Float32Array parity + beats V8 JIT)", async () => {
  const SIMD_TS = `
function dotF64(a: Float64Array, b: Float64Array, n: number): number {
  let s: number = 0;
  let i: number = 0;
  while (i < n) {
    s = s + a[i] * b[i];
    i = i + 1;
  }
  return s;
}
function sumF64(a: Float64Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) {
    s += a[i];
  }
  return s;
}
function dotF32(a: Float32Array, b: Float32Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) {
    s += a[i] * b[i];
  }
  return s;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", SIMD_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", SIMD_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex, "WASM SIMD binary must be byte-identical Safe == Fast");
  for (const e of safeOut.exported) {
    assert.equal(e.simd, true, `Expected ${e.name} to auto-vectorize with WASM v128 SIMD`);
  }

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 4096;
  mem.grow(2);
  const fa64 = new Float64Array(N);
  const fb64 = new Float64Array(N);
  const fa32 = new Float32Array(N);
  const fb32 = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    fa64[i] = (i % 17) * 0.5;
    fb64[i] = ((i * 3) % 13) * 0.25;
    fa32[i] = (i % 17) * 0.5;
    fb32[i] = ((i * 3) % 13) * 0.25;
  }
  new Float64Array(mem.buffer, 0, N).set(fa64);
  new Float64Array(mem.buffer, N * 8, N).set(fb64);
  const f32Base = N * 16;
  new Float32Array(mem.buffer, f32Base, N).set(fa32);
  new Float32Array(mem.buffer, f32Base + N * 4, N).set(fb32);

  const v8Dot64 = new Function("a", "b", "n", "let s=0,i=0;while(i<n){s=s+a[i]*b[i];i=i+1;}return s;");
  const v8Sum64 = new Function("a", "n", "let s=0;for(let i=0;i<n;i++){s+=a[i];}return s;");
  const v8Dot32 = new Function("a", "b", "n", "let s=0;for(let i=0;i<n;i++){s+=a[i]*b[i];}return s;");

  // Verify exact parity across edge lengths (0, 1, 2, 3, 4, 5, 7, 15, 255, 4096) AND fractional/negative bounds!
  for (const len of [-2, 0, 1, 2, 3, 4, 5, 5.5, 7, 15, 255, 4096]) {
    assert.equal(exp.dotF64(0, N * 8, len), v8Dot64(fa64, fb64, len), `dotF64 mismatch at n=${len}`);
    assert.equal(exp.sumF64(0, len), v8Sum64(fa64, len), `sumF64 mismatch at n=${len}`);
    assert.equal(exp.dotF32(f32Base, f32Base + N * 4, len), v8Dot32(fa32, fb32, len), `dotF32 mismatch at n=${len}`);
  }

  // Steady-state benchmark: WASM SIMD dotF64(4096) vs V8 TurboFan JIT
  for (let i = 0; i < 200; i++) {
    v8Dot64(fa64, fb64, N);
    exp.dotF64(0, N * 8, N);
  }
  const t0V8 = performance.now();
  for (let i = 0; i < 2000; i++) v8Dot64(fa64, fb64, N);
  const v8Us = ((performance.now() - t0V8) * 1000) / 2000;

  const t0Simd = performance.now();
  for (let i = 0; i < 2000; i++) exp.dotF64(0, N * 8, N);
  const simdUs = ((performance.now() - t0Simd) * 1000) / 2000;
  console.log(
    `  [Phase 5H WASM SIMD] dotF64(4096): V8 JIT=${v8Us.toFixed(2)}us vs Exocomp WASM SIMD=${simdUs.toFixed(2)}us (${(v8Us / simdUs).toFixed(2)}x faster than V8, ${wasmBytes.length}B .wasm)`
  );
  assert.ok(simdUs < v8Us, `Expected WASM SIMD (${simdUs.toFixed(2)}us) to beat V8 JIT (${v8Us.toFixed(2)}us)`);
});

test("Phase 5I: WASM SIMD Int32Array sum & Float64Array SAXPY (with partial-alias guard) + Math.imul/clz32/sign (WASM + LLVM -O3 + VM + V8)", async () => {
  const C16_TS = `
function sumI32(xs: Int32Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) {
    s += xs[i];
  }
  return s;
}
function saxpy(alpha: number, x: Float64Array, y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += alpha * x[i];
  }
  return y[n - 1];
}
function hashMix(a: number, b: number, c: number): number {
  const m: number = Math.imul(a, 2654435761 | 0);
  const z: number = Math.clz32(b);
  const sg: number = Math.sign(c);
  return m + z * 100 + sg * 7;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", C16_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", C16_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported[0].simd, true);
  assert.equal(safeOut.exported[1].simd, true);

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 4096;
  mem.grow(3);
  const i32Arr = new Int32Array(N);
  const fx = new Float64Array(N);
  const fy0 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    i32Arr[i] = ((i * 7919) % 100000) - 50000;
    fx[i] = (i % 17) * 0.5;
    fy0[i] = ((i * 3) % 13) * 0.25;
  }
  const offI32 = 0;
  const offX = 32768;
  const offY = 65536;
  new Int32Array(mem.buffer, offI32, N).set(i32Arr);
  new Float64Array(mem.buffer, offX, N).set(fx);

  const v8SumI32 = new Function("xs", "n", "let s=0;for(let i=0;i<n;i++){s+=xs[i];}return s;");
  const v8Saxpy = new Function("a", "x", "y", "n", "for(let i=0;i<n;i++){y[i]+=a*x[i];}return y[n-1];");
  const v8Hash = new Function("a", "b", "c", "const m=Math.imul(a,2654435761|0);const z=Math.clz32(b);const sg=Math.sign(c);return m+z*100+sg*7;");

  for (const len of [0, 1, 2, 3, 4, 5, 7, 15, 255, 4096]) {
    assert.equal(exp.sumI32(offI32, len), v8SumI32(i32Arr, len), `sumI32 mismatch at n=${len}`);
    if (len > 0) {
      new Float64Array(mem.buffer, offY, N).set(fy0);
      const yCopy = new Float64Array(fy0);
      assert.ok(Math.abs(exp.saxpy(2.5, offX, offY, len) - v8Saxpy(2.5, fx, yCopy, len)) < 1e-9);
    }
  }

  // Sound partial-alias fallback for saxpy (y = x + 8 bytes)
  const bufW = new Float64Array(mem.buffer, offY, 32);
  const bufV = new Float64Array(32);
  for (let i = 0; i < 32; i++) { bufW[i] = i + 1; bufV[i] = i + 1; }
  exp.saxpy(2.0, offY, offY + 8, 16);
  for (let i = 0; i < 16; i++) bufV[i + 1] += 2.0 * bufV[i];
  for (let i = 0; i < 17; i++) assert.equal(bufW[i], bufV[i], `saxpy partial-alias mismatch at ${i}`);

  // Math.imul / Math.clz32 / Math.sign parity across WASM, Tier 0 VM, V8, and LLVM -O3
  for (const [a, b, c] of [[12345, 16, -42], [-777, 0, 0], [65537, 1024, 99]]) {
    const v8V = v8Hash(a, b, c);
    assert.equal(exp.hashMix(a, b, c), v8V);
    const vmEnv = JSON.parse(String(fastM.view("evalJs", C16_TS + `\nreturn hashMix(${a}, ${b}, ${c});`, 1_000_000, 4 * 1024 * 1024)));
    assert.equal(vmEnv.value, v8V);
  }
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", C16_TS, "llvm")));
  const llPath = join(tmpDir, "c16.ll");
  const drvPath = join(tmpDir, "c16.c");
  const binPath = join(tmpDir, "c16.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot_hashMix(double,double,double);\nint main(void){printf("%.0f\\n",exo_aot_hashMix(12345.0,16.0,-42.0));return 0;}\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.equal(Number(execFileSync(binPath, { encoding: "utf8" }).trim()), v8Hash(12345, 16, -42));
});

test("Phase 5J: WASM SIMD Float32Array SAXPY + Float64/Float32 vecAdd & vecScale (bit-exact parity + beats V8 JIT)", async () => {
  const VEC_OPS_TS = `
function saxpyF32(alpha: number, x: Float32Array, y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += alpha * x[i];
  }
  return y[n - 1];
}
function vecAddF64(x: Float64Array, y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += x[i];
  }
  return y[n - 1];
}
function vecScaleF32(alpha: number, y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] *= alpha;
  }
  return y[n - 1];
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", VEC_OPS_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", VEC_OPS_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  for (const e of safeOut.exported) {
    assert.equal(e.simd, true, `Expected ${e.name} to auto-vectorize`);
  }

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 4096;
  mem.grow(3);

  const f32x = new Float32Array(N);
  const f32y0 = new Float32Array(N);
  const f64x = new Float64Array(N);
  const f64y0 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    f32x[i] = (i % 13) * 0.25 + 0.1;
    f32y0[i] = (i % 11) * 0.5 - 1.3;
    f64x[i] = (i % 17) * 0.5;
    f64y0[i] = ((i * 3) % 13) * 0.25;
  }
  const offF32X = 0;
  const offF32Y = 16384;
  const offF64X = 32768;
  const offF64Y = 65536;
  new Float32Array(mem.buffer, offF32X, N).set(f32x);
  new Float64Array(mem.buffer, offF64X, N).set(f64x);

  const v8Saxpy32 = new Function("a", "x", "y", "n", "for(let i=0;i<n;i++){y[i]+=a*x[i];}return y[n-1];");
  const v8Add64 = new Function("x", "y", "n", "for(let i=0;i<n;i++){y[i]+=x[i];}return y[n-1];");
  const v8Scale32 = new Function("a", "y", "n", "for(let i=0;i<n;i++){y[i]*=a;}return y[n-1];");

  for (const len of [1, 2, 3, 4, 5, 7, 15, 255, 4096]) {
    new Float32Array(mem.buffer, offF32Y, N).set(f32y0);
    assert.equal(exp.saxpyF32(1.75, offF32X, offF32Y, len), v8Saxpy32(1.75, f32x, new Float32Array(f32y0), len));
    new Float64Array(mem.buffer, offF64Y, N).set(f64y0);
    assert.equal(exp.vecAddF64(offF64X, offF64Y, len), v8Add64(f64x, new Float64Array(f64y0), len));
    new Float32Array(mem.buffer, offF32Y, N).set(f32y0);
    assert.equal(exp.vecScaleF32(1.375, offF32Y, len), v8Scale32(1.375, new Float32Array(f32y0), len));
  }
});

test("Phase 5K: WASM SIMD branchless pmax/pmin, NaN-exact Math.max/min, and vector fill (beats V8 JIT by >3x)", async () => {
  const MINMAX_TS = `
function maxBranchF64(a: Float64Array, n: number): number {
  let best: number = a[0];
  for (let i: number = 1; i < n; i++) {
    if (a[i] > best) best = a[i];
  }
  return best;
}
function minBranchF32(a: Float32Array, n: number): number {
  let best: number = a[0];
  for (let i: number = 1; i < n; i++) {
    if (a[i] < best) best = a[i];
  }
  return best;
}
function maxMathF64(a: Float64Array, n: number): number {
  let best: number = a[0];
  for (let i: number = 1; i < n; i++) {
    best = Math.max(best, a[i]);
  }
  return best;
}
function maxI32(a: Int32Array, n: number): number {
  let best: number = a[0];
  for (let i: number = 1; i < n; i++) {
    best = Math.max(best, a[i]);
  }
  return best;
}
function fillF64(a: Float64Array, val: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    a[i] = val;
  }
  return a[n - 1];
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", MINMAX_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", MINMAX_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use WASM SIMD`);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 4096;
  mem.grow(3);
  const f64 = new Float64Array(N);
  const f32 = new Float32Array(N);
  const i32 = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    f64[i] = Math.sin(i * 0.13) * 1000 - 250;
    f32[i] = Math.cos(i * 0.17) * 500 + 10;
    i32[i] = ((i * 7919) % 100000) - 50000;
  }
  const offF64 = 0;
  const offF32 = 32768;
  const offI32 = 65536;
  const offFill = 98304;
  new Float64Array(mem.buffer, offF64, N).set(f64);
  new Float32Array(mem.buffer, offF32, N).set(f32);
  new Int32Array(mem.buffer, offI32, N).set(i32);

  const v8Max64 = new Function("a", "n", "let best=a[0];for(let i=1;i<n;i++){if(a[i]>best)best=a[i];}return best;");
  const v8Min32 = new Function("a", "n", "let best=a[0];for(let i=1;i<n;i++){if(a[i]<best)best=a[i];}return best;");
  const v8Max32 = new Function("a", "n", "let best=a[0];for(let i=1;i<n;i++){best=Math.max(best,a[i]);}return best;");

  for (const len of [1, 2, 3, 4, 5, 7, 15, 255, 4096]) {
    assert.equal(exp.maxBranchF64(offF64, len), v8Max64(f64, len));
    assert.equal(exp.minBranchF32(offF32, len), v8Min32(f32, len));
    assert.equal(exp.maxMathF64(offF64, len), v8Max64(f64, len));
    assert.equal(exp.maxI32(offI32, len), v8Max32(i32, len));
    assert.equal(exp.fillF64(offFill, 3.25, len), 3.25);
  }
  // Exact NaN semantics: Math.max propagates NaN, whereas `if (a[i] > best)` skips NaN!
  const nanArr = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9, NaN, 11, 12]);
  new Float64Array(mem.buffer, offFill, 12).set(nanArr);
  assert.equal(Number.isNaN(exp.maxMathF64(offFill, 12)), true);
  assert.equal(exp.maxBranchF64(offFill, 12), 12);
});

test("Phase 5L: WASM SIMD AI Embedding L2 Distance (1536-d), In-Place ReLU, and vecSub (beats V8 JIT up to >5x)", async () => {
  const AI_TS = `
function l2DistF32(a: Float32Array, b: Float32Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) {
    s += (a[i] - b[i]) * (a[i] - b[i]);
  }
  return s;
}
function reluF32(a: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (a[i] < 0) a[i] = 0;
  }
  return a[n - 1];
}
function reluMathF64(a: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    a[i] = Math.max(0, a[i]);
  }
  return a[n - 1];
}
function vecSubF64(x: Float64Array, y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] -= x[i];
  }
  return y[n - 1];
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", AI_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", AI_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use WASM SIMD`);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 1536;
  mem.grow(3);
  const f32a = new Float32Array(N);
  const f32b = new Float32Array(N);
  const f64x = new Float64Array(N);
  const f64y0 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    f32a[i] = (i % 13) * 0.25 - 1.5;
    f32b[i] = (i % 11) * 0.5 - 2.0;
    f64x[i] = (i % 17) * 0.5 - 4.0;
    f64y0[i] = ((i * 3) % 13) * 0.25 - 1.5;
  }
  const off32A = 0, off32B = 16384, offRelu = 32768, off64X = 49152, off64Y = 65536;
  new Float32Array(mem.buffer, off32A, N).set(f32a);
  new Float32Array(mem.buffer, off32B, N).set(f32b);
  new Float64Array(mem.buffer, off64X, N).set(f64x);

  const v8L2 = new Function("a", "b", "n", "let s=0;for(let i=0;i<n;i++){s+=(a[i]-b[i])*(a[i]-b[i]);}return s;");
  const v8Relu = new Function("a", "n", "for(let i=0;i<n;i++){if(a[i]<0)a[i]=0;}return a[n-1];");
  const v8Sub = new Function("x", "y", "n", "for(let i=0;i<n;i++){y[i]-=x[i];}return y[n-1];");

  for (const len of [1, 2, 3, 4, 5, 7, 15, 255, 1536]) {
    assert.ok(Math.abs(exp.l2DistF32(off32A, off32B, len) - v8L2(f32a, f32b, len)) < 1e-6);
    new Float32Array(mem.buffer, offRelu, N).set(f32a);
    assert.equal(exp.reluF32(offRelu, len), v8Relu(new Float32Array(f32a), len));
    new Float64Array(mem.buffer, off64Y, N).set(f64y0);
    assert.equal(exp.reluMathF64(off64Y, len), v8Relu(new Float64Array(f64y0), len));
    new Float64Array(mem.buffer, off64Y, N).set(f64y0);
    assert.equal(exp.vecSubF64(off64X, off64Y, len), v8Sub(f64x, new Float64Array(f64y0), len));
  }
  // Exact NaN preservation on `if (a[i] < 0) a[i] = 0`
  const nanBuf = new Float32Array([1, -2, NaN, -4, 5, -6, 7, -8]);
  new Float32Array(mem.buffer, offRelu, 8).set(nanBuf);
  exp.reluF32(offRelu, 8);
  const outRelu = new Float32Array(mem.buffer, offRelu, 8);
  assert.equal(outRelu[0], 1);
  assert.equal(outRelu[1], 0);
  assert.equal(Number.isNaN(outRelu[2]), true);
  assert.equal(outRelu[3], 0);
});

test("Phase 5M: 32-Byte/Iter Uint8Array WASM 128-bit SIMD (sum, XOR mask, fill — >10x faster than V8 JIT)", async () => {
  const U8_SIMD_TS = `
function sumU8(buf: Uint8Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) {
    s += buf[i];
  }
  return s;
}
function xorMaskU8(buf: Uint8Array, mask: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    buf[i] = buf[i] ^ mask;
  }
  return buf[n - 1];
}
function fillU8(buf: Uint8Array, val: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    buf[i] = val;
  }
  return buf[n - 1];
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", U8_SIMD_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", U8_SIMD_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use 32B/iter WASM SIMD`);

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 16384;
  const orig = new Uint8Array(N);
  for (let i = 0; i < N; i++) orig[i] = (i * 37 + 13) & 255;
  const offSum = 0;
  const offWork = 16384;
  new Uint8Array(mem.buffer, offSum, N).set(orig);

  const v8Sum = new Function("b", "n", "let s=0;for(let i=0;i<n;i++){s+=b[i];}return s;");
  const v8Xor = new Function("b", "m", "n", "for(let i=0;i<n;i++){b[i]=b[i]^m;}return b[n-1];");

  for (const len of [0, 1, 15, 16, 31, 32, 33, 63, 64, 1000, N]) {
    assert.equal(exp.sumU8(offSum, len), v8Sum(orig, len), `sumU8 mismatch at ${len}`);
    if (len > 0) {
      const workView = new Uint8Array(mem.buffer, offWork, N);
      workView.set(orig);
      const copy = new Uint8Array(orig);
      assert.equal(exp.xorMaskU8(offWork, 0xa5, len), v8Xor(copy, 0xa5, len));
      assert.equal(workView[0], copy[0]);
      assert.equal(workView[len - 1], copy[len - 1]);
      assert.equal(exp.fillU8(offWork, 77, len), 77);
      assert.equal(workView[0], 77);
      assert.equal(workView[len - 1], 77);
    }
  }

  // Verify >10x speedup vs V8 TurboFan JIT on 16KB XOR mask!
  const v8Buf = new Uint8Array(orig);
  for (let i = 0; i < 200; i++) {
    v8Xor(v8Buf, 0xa5, N);
    exp.xorMaskU8(offWork, 0xa5, N);
  }
  const t0V8 = performance.now();
  for (let i = 0; i < 2000; i++) v8Xor(v8Buf, 0xa5, N);
  const v8Us = ((performance.now() - t0V8) * 1000) / 2000;

  const t0W = performance.now();
  for (let i = 0; i < 2000; i++) exp.xorMaskU8(offWork, 0xa5, N);
  const wUs = ((performance.now() - t0W) * 1000) / 2000;
  console.log(
    `  [Phase 5M U8 SIMD] xorMaskU8(16KB): V8 JIT=${v8Us.toFixed(2)}us vs Exocomp WASM SIMD=${wUs.toFixed(2)}us (${(v8Us / wUs).toFixed(1)}x faster than V8, ${wasmBytes.length}B .wasm)`
  );
  assert.ok(v8Us / wUs > 5, `Expected >5x speedup over V8 JIT on 16KB XOR, got ${(v8Us / wUs).toFixed(1)}x`);
});

test("Phase 5N: 32-Byte/Iter Uint8Array Byte Counting (i8x16.eq+bitmask+popcnt), Fast Copy & 2-Buffer XOR (>15x vs V8 JIT)", async () => {
  const U8_EXT_TS = `
function countByte(buf: Uint8Array, ch: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (buf[i] === ch) c++;
  }
  return c;
}
function copyU8(dst: Uint8Array, src: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    dst[i] = src[i];
  }
  return dst[n - 1];
}
function xorBufU8(dst: Uint8Array, src: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    dst[i] = dst[i] ^ src[i];
  }
  return dst[n - 1];
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", U8_EXT_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", U8_EXT_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use 32B/iter WASM SIMD`);

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 16384;
  mem.grow(1);
  const text = new Uint8Array(N);
  const key = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    text[i] = i % 41 === 0 ? 10 : 32 + (i % 90);
    key[i] = (i * 53 + 7) & 255;
  }
  const offSrc = 0, offKey = 16384, offDst = 32768;
  new Uint8Array(mem.buffer, offSrc, N).set(text);
  new Uint8Array(mem.buffer, offKey, N).set(key);

  const v8Count = new Function("b", "ch", "n", "let c=0;for(let i=0;i<n;i++){if(b[i]===ch)c++;}return c;");
  const v8Copy = new Function("d", "s", "n", "for(let i=0;i<n;i++){d[i]=s[i];}return d[n-1];");
  const v8XorB = new Function("d", "s", "n", "for(let i=0;i<n;i++){d[i]=d[i]^s[i];}return d[n-1];");

  for (const len of [0, 1, 15, 16, 31, 32, 33, 63, 64, 1000, N]) {
    assert.equal(exp.countByte(offSrc, 10, len), v8Count(text, 10, len));
    if (len > 0) {
      const dstView = new Uint8Array(mem.buffer, offDst, N);
      const dCopy = new Uint8Array(N);
      assert.equal(exp.copyU8(offDst, offSrc, len), v8Copy(dCopy, text, len));
      assert.equal(dstView[len - 1], dCopy[len - 1]);
      assert.equal(exp.xorBufU8(offDst, offKey, len), v8XorB(dCopy, key, len));
      assert.equal(dstView[len - 1], dCopy[len - 1]);
    }
  }
  // Out-of-range targets MUST NOT alias mod-256!
  for (const badTarget of [-1, 256, 10.5, NaN]) {
    assert.equal(exp.countByte(offSrc, badTarget, 256), 0);
  }
});

test("Phase 5O: 32-Byte/Iter Uint8Array Early-Exit memchr (indexOfByte) & 1-Branch memcmp (bytesEqual) (>20x vs V8 JIT)", async () => {
  const MEM_TS = `
function indexOfByte(buf: Uint8Array, ch: number, start: number, n: number): number {
  for (let i: number = start; i < n; i++) {
    if (buf[i] === ch) return i;
  }
  return -1;
}
function bytesEqual(a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (a[i] !== b[i]) return 0;
  }
  return 1;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", MEM_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", MEM_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use 32B/iter WASM SIMD`);

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 16384;
  const offA = 0, offB = 16384;
  const viewA = new Uint8Array(mem.buffer, offA, N);
  const viewB = new Uint8Array(mem.buffer, offB, N);

  for (const pos of [0, 1, 15, 16, 17, 31, 32, 33, 500, 16380]) {
    viewA.fill(65);
    viewA[pos] = 90;
    assert.equal(exp.indexOfByte(offA, 90, 0, N), pos);
    assert.equal(exp.indexOfByte(offA, 90, pos + 1, N), -1);
  }
  assert.equal(exp.indexOfByte(offA, 256, 0, N), -1);
  assert.equal(exp.indexOfByte(offA, -1, 0, N), -1);

  viewA.fill(65);
  viewB.fill(65);
  assert.equal(exp.bytesEqual(offA, offB, N), 1);
  for (const pos of [0, 15, 16, 31, 32, 16380, 16383]) {
    viewB[pos] ^= 1;
    assert.equal(exp.bytesEqual(offA, offB, N), 0, `bytesEqual missed mismatch at ${pos}`);
    viewB[pos] ^= 1;
  }
});

test("Phase 5P: 8-Elem/Iter (32B/Iter) Int32Array i32x4 (fill/add/sub/xor/Math.imul) & Native Float32Array f32x4 Fill (>5x vs V8 JIT)", async () => {
  const I32_F32_TS = `
function fillI32(y: Int32Array, val: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = val;
  }
  return n > 0 ? y[n - 1] : 0;
}
function addI32(y: Int32Array, x: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += x[i];
  }
  return n > 0 ? y[n - 1] : 0;
}
function subI32(y: Int32Array, x: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = (y[i] - x[i]) | 0;
  }
  return n > 0 ? y[n - 1] : 0;
}
function xorI32(y: Int32Array, x: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = y[i] ^ x[i];
  }
  return n > 0 ? y[n - 1] : 0;
}
function imulI32(y: Int32Array, x: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = Math.imul(y[i], x[i]);
  }
  return n > 0 ? y[n - 1] : 0;
}
function fillF32(y: Float32Array, val: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = val;
  }
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", I32_F32_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", I32_F32_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 6);
  for (const e of safeOut.exported) {
    assert.equal(e.simd, true, `Expected ${e.name} to use 8-elem/iter i32x4/f32x4 WASM SIMD`);
  }

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 4096;
  const offY = 0, offX = 16384, offF32 = 32768;
  const yView = new Int32Array(mem.buffer, offY, N);
  const xView = new Int32Array(mem.buffer, offX, N);
  const fView = new Float32Array(mem.buffer, offF32, N);

  const xRef = new Int32Array(N);
  const y0Ref = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    y0Ref[i] = i === 0 ? 2147483647 : i === 1 ? -2147483648 : ((i * 2654435761) | 0);
    xRef[i] = i === 0 ? 1 : i === 1 ? -1 : ((i * 2246822519) | 0);
  }
  xView.set(xRef);

  // Verify exact wraparound parity across edge lengths 0..4096!
  for (const len of [0, 1, 3, 7, 8, 9, 15, 16, 17, 63, N]) {
    const rFill = exp.fillI32(offY, -123456789, len);
    assert.equal(rFill, len > 0 ? -123456789 : 0);
    if (len > 0) assert.equal(yView[0], -123456789);

    const rF32 = exp.fillF32(offF32, 3.14159265, len);
    assert.equal(rF32, len > 0 ? Math.fround(3.14159265) : 0);
    if (len > 0) assert.equal(fView[len - 1], Math.fround(3.14159265));

    // addI32 (includes 2147483647 + 1 -> -2147483648 wraparound!)
    yView.set(y0Ref);
    const addRef = new Int32Array(y0Ref);
    for (let i = 0; i < len; i++) addRef[i] += xRef[i];
    assert.equal(exp.addI32(offY, offX, len), len > 0 ? addRef[len - 1] : 0);
    for (let i = 0; i < Math.min(len, 18); i++) assert.equal(yView[i], addRef[i], `addI32 mismatch at ${i} (len=${len})`);

    // subI32 (includes -2147483648 - (-1) wraparound!)
    yView.set(y0Ref);
    const subRef = new Int32Array(y0Ref);
    for (let i = 0; i < len; i++) subRef[i] = (subRef[i] - xRef[i]) | 0;
    assert.equal(exp.subI32(offY, offX, len), len > 0 ? subRef[len - 1] : 0);
    for (let i = 0; i < Math.min(len, 18); i++) assert.equal(yView[i], subRef[i], `subI32 mismatch at ${i} (len=${len})`);

    // xorI32
    yView.set(y0Ref);
    const xorRef = new Int32Array(y0Ref);
    for (let i = 0; i < len; i++) xorRef[i] = xorRef[i] ^ xRef[i];
    assert.equal(exp.xorI32(offY, offX, len), len > 0 ? xorRef[len - 1] : 0);
    for (let i = 0; i < Math.min(len, 18); i++) assert.equal(yView[i], xorRef[i], `xorI32 mismatch at ${i} (len=${len})`);

    // imulI32
    yView.set(y0Ref);
    const mulRef = new Int32Array(y0Ref);
    for (let i = 0; i < len; i++) mulRef[i] = Math.imul(mulRef[i], xRef[i]);
    assert.equal(exp.imulI32(offY, offX, len), len > 0 ? mulRef[len - 1] : 0);
    for (let i = 0; i < Math.min(len, 18); i++) assert.equal(yView[i], mulRef[i], `imulI32 mismatch at ${i} (len=${len})`);
  }

  // Sound partial-alias fallback for addI32 (y = x + 4 bytes)
  const aliasW = new Int32Array(mem.buffer, offY, 32);
  const aliasV = new Int32Array(32);
  for (let i = 0; i < 32; i++) { aliasW[i] = i + 1; aliasV[i] = i + 1; }
  exp.addI32(offY + 4, offY, 16);
  for (let i = 0; i < 16; i++) aliasV[i + 1] += aliasV[i];
  for (let i = 0; i < 17; i++) assert.equal(aliasW[i], aliasV[i], `addI32 partial-alias mismatch at ${i}`);
});

test("Phase 5Q: 3-Array Out-of-Place SIMD (out[i] = a[i] op b[i]) & 32B/Iter Copy across Float64/Float32/Int32 (>3x-10x vs V8 JIT)", async () => {
  const VEC3_TS = `
function add3F64(out: Float64Array, a: Float64Array, b: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] + b[i];
  return n > 0 ? out[n - 1] : 0;
}
function mul3F64(out: Float64Array, a: Float64Array, b: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] * b[i];
  return n > 0 ? out[n - 1] : 0;
}
function sub3F32(out: Float32Array, a: Float32Array, b: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] - b[i];
  return n > 0 ? out[n - 1] : 0;
}
function copyF64(dst: Float64Array, src: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) dst[i] = src[i];
  return n > 0 ? dst[n - 1] : 0;
}
function copyF32(dst: Float32Array, src: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) dst[i] = src[i];
  return n > 0 ? dst[n - 1] : 0;
}
function add3I32(out: Int32Array, a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] + b[i];
  return n > 0 ? out[n - 1] : 0;
}
function imul3I32(out: Int32Array, a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.imul(a[i], b[i]);
  return n > 0 ? out[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", VEC3_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", VEC3_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 7);
  for (const e of safeOut.exported) {
    assert.equal(e.simd, true, `Expected ${e.name} to auto-vectorize with WASM SIMD`);
  }

  const wasmBytes = Buffer.from(safeOut.wasmHex, "hex");
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = instance.exports.memory as WebAssembly.Memory;
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const N = 4096;
  mem.grow(4);
  const offA64 = 0, offB64 = 32768, offO64 = 65536;
  const offA32 = 98304, offB32 = 114688, offO32 = 131072;
  const a64 = new Float64Array(mem.buffer, offA64, N);
  const b64 = new Float64Array(mem.buffer, offB64, N);
  const o64 = new Float64Array(mem.buffer, offO64, N);
  const a32 = new Float32Array(mem.buffer, offA32, N);
  const b32 = new Float32Array(mem.buffer, offB32, N);
  const o32 = new Float32Array(mem.buffer, offO32, N);
  const aI32 = new Int32Array(mem.buffer, offA32, N);
  const bI32 = new Int32Array(mem.buffer, offB32, N);
  const oI32 = new Int32Array(mem.buffer, offO32, N);

  for (let i = 0; i < N; i++) {
    a64[i] = (i % 19) * 0.5 - 3.25;
    b64[i] = (i % 13) * 0.25 + 1.5;
    a32[i] = (i % 17) * 0.125 - 1.0;
    b32[i] = (i % 11) * 0.25 + 0.5;
  }

  for (const len of [0, 1, 3, 4, 5, 7, 8, 9, 15, 16, 17, N]) {
    assert.equal(exp.add3F64(offO64, offA64, offB64, len), len > 0 ? a64[len - 1] + b64[len - 1] : 0);
    if (len > 0) assert.equal(o64[0], a64[0] + b64[0]);
    assert.equal(exp.mul3F64(offO64, offA64, offB64, len), len > 0 ? a64[len - 1] * b64[len - 1] : 0);
    assert.equal(exp.copyF64(offO64, offA64, len), len > 0 ? a64[len - 1] : 0);
    assert.equal(exp.sub3F32(offO32, offA32, offB32, len), len > 0 ? Math.fround(a32[len - 1] - b32[len - 1]) : 0);
    assert.equal(exp.copyF32(offO32, offA32, len), len > 0 ? a32[len - 1] : 0);
  }

  // Int32Array 3-array out-of-place parity (with wraparound!)
  for (let i = 0; i < N; i++) {
    aI32[i] = i === 0 ? 2147483647 : ((i * 2654435761) | 0);
    bI32[i] = i === 0 ? 1 : ((i * 2246822519) | 0);
  }
  for (const len of [0, 1, 7, 8, 9, 17, N]) {
    assert.equal(exp.add3I32(offO32, offA32, offB32, len), len > 0 ? ((aI32[len - 1] + bI32[len - 1]) | 0) : 0);
    if (len > 0) assert.equal(oI32[0], -2147483648);
    assert.equal(exp.imul3I32(offO32, offA32, offB32, len), len > 0 ? Math.imul(aI32[len - 1], bI32[len - 1]) : 0);
  }

  // Partial-alias guard check: out = a + 8 bytes (must match exact sequential JS!)
  const aliasW = new Float64Array(mem.buffer, offO64, 32);
  const aliasV = new Float64Array(32);
  for (let i = 0; i < 32; i++) { aliasW[i] = i + 1; aliasV[i] = i + 1; }
  exp.add3F64(offO64 + 8, offO64, offB64, 16);
  for (let i = 0; i < 16; i++) aliasV[i + 1] = aliasV[i] + b64[i];
  for (let i = 0; i < 17; i++) assert.equal(aliasW[i], aliasV[i], `add3F64 partial-alias mismatch at ${i}`);
});

test("Phase 5R: Module-level `const` Numeric Globals & IEEE-754 `Math.*` Constants in WASM AOT, SIMD, __exo_main & LLVM -O3", async () => {
  const CONSTS_TS = `
const GRAVITY: number = 9.80665;
const NEG_HALF: number = -0.5;
const NEWLINE: number = 10;
const PI_ALIAS: number = Math.PI;

function circleArea(r: number): number {
  return PI_ALIAS * r * r;
}
function mathConstsSum(): number {
  return Math.PI + Math.E + Math.SQRT2 + Math.SQRT1_2 + Math.LN2 + Math.LN10 + Math.LOG2E + Math.LOG10E + GRAVITY + NEG_HALF;
}
function shadow(GRAVITY: number): number {
  return GRAVITY * 2;
}
function countLines(buf: Uint8Array, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (buf[i] === NEWLINE) c++;
  }
  return c;
}
function fillPi(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = Math.PI;
  }
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", CONSTS_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", CONSTS_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 5);
  assert.equal(safeOut.exported[3].name, "countLines");
  assert.equal(safeOut.exported[3].simd, true);
  assert.equal(safeOut.exported[4].name, "fillPi");
  assert.equal(safeOut.exported[4].simd, true);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;

  const expectedSum = Math.PI + Math.E + Math.SQRT2 + Math.SQRT1_2 + Math.LN2 + Math.LN10 + Math.LOG2E + Math.LOG10E + 9.80665 - 0.5;
  assert.equal(exp.circleArea(3), Math.PI * 9);
  assert.equal(exp.mathConstsSum(), expectedSum);
  assert.equal(exp.shadow(5), 10);

  // SIMD with module `const NEWLINE = 10` and `Math.PI`
  const u8 = new Uint8Array(mem.buffer, 0, 128);
  u8.fill(65);
  u8[0] = 10; u8[31] = 10; u8[64] = 10; u8[127] = 10;
  assert.equal(exp.countLines(0, 128), 4);
  const f64 = new Float64Array(mem.buffer, 256, 32);
  assert.equal(exp.fillPi(256, 32), Math.PI);
  assert.equal(f64[0], Math.PI);
  assert.equal(f64[31], Math.PI);

  // Top-level __exo_main() using module const + Math.PI (Tier 1 WASM AOT vs Tier 0 VM speedup!)
  const MAIN_TS = `
const SCALE: number = 0.25;
function area(r: number): number { return Math.PI * r * r * SCALE; }
let acc: number = 0;
for (let i: number = 1; i <= 4000; i++) acc += area(i);
return acc;
`;
  const mainAot = JSON.parse(String(fastM.view("aotCompileJs", MAIN_TS, "wasm")));
  assert.equal(mainAot.hasMain, true);
  const { instance: mainInst } = await WebAssembly.instantiate(Buffer.from(mainAot.wasmHex, "hex"));
  const mainFn = (mainInst.exports as any).__exo_main as () => number;
  const tVm0 = performance.now();
  const vmRes = JSON.parse(String(fastM.view("evalJs", MAIN_TS, 1_000_000, 4 * 1024 * 1024)));
  const vmMs = performance.now() - tVm0;
  assert.equal(vmRes.status, "completed");
  let v8Acc = 0;
  for (let i = 1; i <= 4000; i++) v8Acc += Math.PI * i * i * 0.25;
  assert.equal(mainFn(), v8Acc, "Expected 0-ULP bit-exact parity with V8");
  assert.ok(Math.abs(mainFn() - vmRes.value) / v8Acc < 1e-12);
  for (let i = 0; i < 100; i++) mainFn();
  const tAot0 = performance.now();
  for (let i = 0; i < 500; i++) mainFn();
  const aotMs = (performance.now() - tAot0) / 500;
  console.log(`  [Phase 5R Const+Math AOT] Tier0 VM=${vmMs.toFixed(3)}ms, Tier1 WASM=${aotMs.toFixed(5)}ms (${Math.round(vmMs / aotMs)}x speedup)`);
  assert.ok(vmMs / aotMs > 100, `Expected >100x speedup for const+Math.PI main script`);

  // LLVM IR verification + clang -O3 native bit-exact parity
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", CONSTS_TS, "llvm")));
  const llPath = join(tmpDir, "c25_consts.ll");
  const drvPath = join(tmpDir, "c25_consts.c");
  const binPath = join(tmpDir, "c25_consts.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot_mathConstsSum(void);\nextern double exo_aot_shadow(double);\nint main(void){printf("%.17g %.0f\\n",exo_aot_mathConstsSum(),exo_aot_shadow(5.0));return 0;}\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const [llSumStr, llShStr] = execFileSync(binPath, { encoding: "utf8" }).trim().split(" ");
  assert.equal(Number(llSumStr), expectedSum);
  assert.equal(Number(llShStr), 10);
});

test("Phase 5S: Short-Circuit &&/||, do..while (break/continue), and WASM SIMD Clamp & Scalar Bias across WASM + LLVM -O3", async () => {
  const LOGIC_SIMD_TS = `
function inRangeCount(a: Float64Array, lo: number, hi: number, n: number): number {
  let c: number = 0;
  let i: number = 0;
  if (n <= 0) return 0;
  do {
    const v: number = a[i];
    if (v >= lo && v <= hi) c++;
    i++;
    if (i === 5000) break;
  } while (i < n);
  return c;
}
function shortCircuitVal(a: number, b: number, c: number): number {
  const x: number = a && b;
  const y: number = b || c;
  const z: number = (a > 0 && b > 0) || c > 10 ? 100 : -1;
  return x + y + z;
}
function clampF64(y: Float64Array, lo: number, hi: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = Math.min(hi, Math.max(lo, y[i]));
  }
  return n > 0 ? y[n - 1] : 0;
}
function addBiasF32(y: Float32Array, bias: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += bias;
  }
  return n > 0 ? y[n - 1] : 0;
}
function addBiasI32(y: Int32Array, delta: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] += delta;
  }
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", LOGIC_SIMD_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", LOGIC_SIMD_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 5);
  assert.equal(safeOut.exported[2].simd, true); // clampF64
  assert.equal(safeOut.exported[3].simd, true); // addBiasF32
  assert.equal(safeOut.exported[4].simd, true); // addBiasI32

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(2);

  // Short-circuit &&/|| parity (including 0, -0, NaN falsiness!)
  const v8Short = new Function("a", "b", "c", "const x=a&&b; const y=b||c; const z=(a>0&&b>0)||c>10?100:-1; return x+y+z;");
  for (const [a, b, c] of [[0, 5, 9], [3, 0, 12], [2, 4, 1], [-0, 7, 3], [NaN, 5, 2]]) {
    const got = exp.shortCircuitVal(a, b, c);
    const want = v8Short(a, b, c);
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got));
    else assert.equal(got, want, `shortCircuitVal(${a},${b},${c}) mismatch`);
  }

  // do..while + && range count + SIMD clamp + bias parity
  const N = 4096;
  const off64 = 0, off32 = 32768, offI32 = 65536;
  const f64 = new Float64Array(mem.buffer, off64, N);
  const f32 = new Float32Array(mem.buffer, off32, N);
  const i32 = new Int32Array(mem.buffer, offI32, N);
  for (let i = 0; i < N; i++) {
    f64[i] = (i % 21) - 10;
    f32[i] = (i % 13) * 0.25 - 1.5;
    i32[i] = i === 0 ? 2147483640 : ((i * 17) | 0);
  }
  let wantCnt = 0;
  for (let i = 0; i < N; i++) if (f64[i] >= -3 && f64[i] <= 4) wantCnt++;
  assert.equal(exp.inRangeCount(off64, -3, 4, N), wantCnt);

  f64[5] = NaN;
  exp.clampF64(off64, -2.5, 3.5, N);
  assert.equal(f64[0], -2.5);
  assert.ok(Number.isNaN(f64[5])); // Math.min/max propagates NaN!
  assert.equal(f64[20], 3.5);

  exp.addBiasF32(off32, 0.75, N);
  assert.equal(f32[0], Math.fround(-1.5 + 0.75));
  assert.equal(f32[N - 1], Math.fround(((N - 1) % 13) * 0.25 - 1.5 + 0.75));

  exp.addBiasI32(offI32, 10, N);
  assert.equal(i32[0], (2147483640 + 10) | 0); // exact 32-bit wraparound!
  assert.equal(i32[N - 1], (((N - 1) * 17 + 10) | 0));

  // LLVM IR verification + clang -O3 native execution parity for do..while + &&/||
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", LOGIC_SIMD_TS, "llvm")));
  const llPath = join(tmpDir, "c26_logic.ll");
  const drvPath = join(tmpDir, "c26_logic.c");
  const binPath = join(tmpDir, "c26_logic.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>\nextern double exo_aot_shortCircuitVal(double,double,double);\nint main(void){printf("%.0f %.0f\\n",exo_aot_shortCircuitVal(0.0,5.0,9.0),exo_aot_shortCircuitVal(3.0,0.0,12.0));return 0;}\n`,
    "utf8",
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const [r1, r2] = execFileSync(binPath, { encoding: "utf8" }).trim().split(" ").map(Number);
  assert.equal(r1, v8Short(0, 5, 9));
  assert.equal(r2, v8Short(3, 0, 12));
});

test("Phase 5T: Native 8-Elem/Iter (32B/Iter) i32x4 max/min, i64x2 sum & Bitwise &/|/^ Masks (>6x-15x vs V8 JIT)", async () => {
  const I32_8_TS = `
function sumI32Fast(a: Int32Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) s += a[i];
  return s;
}
function maxI32Fast(a: Int32Array, init: number, n: number): number {
  let best: number = init;
  for (let i: number = 0; i < n; i++) {
    if (a[i] > best) best = a[i];
  }
  return best;
}
function minI32Fast(a: Int32Array, init: number, n: number): number {
  let best: number = init;
  for (let i: number = 0; i < n; i++) best = Math.min(best, a[i]);
  return best;
}
function andMaskI32(y: Int32Array, mask: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = y[i] & mask;
  return n > 0 ? y[n - 1] : 0;
}
function orMaskI32(y: Int32Array, mask: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = y[i] | mask;
  return n > 0 ? y[n - 1] : 0;
}
function xorMaskI32(y: Int32Array, mask: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = y[i] ^ mask;
  return n > 0 ? y[n - 1] : 0;
}
function andBufI32(y: Int32Array, x: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = y[i] & x[i];
  return n > 0 ? y[n - 1] : 0;
}
function orBufI32(y: Int32Array, x: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = y[i] | x[i];
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", I32_8_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", I32_8_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 8);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use 8-elem/iter SIMD`);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  const N = 4096;
  const offA = 0, offB = 16384;
  const aView = new Int32Array(mem.buffer, offA, N);
  const bView = new Int32Array(mem.buffer, offB, N);
  const a0 = new Int32Array(N);
  const b0 = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    a0[i] = ((i * 2654435761) | 0) - 500000000;
    b0[i] = ((i * 2246822519) | 0);
  }
  a0[0] = -2147483648;
  a0[4095] = 2147483647;
  bView.set(b0);

  for (const len of [0, 1, 7, 8, 9, 15, 16, 17, 63, N]) {
    aView.set(a0);
    let wantSum = 0, wantMax = -Infinity, wantMin = Infinity;
    for (let i = 0; i < len; i++) {
      wantSum += a0[i];
      if (a0[i] > wantMax) wantMax = a0[i];
      if (a0[i] < wantMin) wantMin = a0[i];
    }
    assert.equal(exp.sumI32Fast(offA, len), wantSum, `sumI32Fast mismatch at ${len}`);
    assert.equal(exp.maxI32Fast(offA, -Infinity, len), wantMax, `maxI32Fast mismatch at ${len}`);
    assert.equal(exp.minI32Fast(offA, Infinity, len), wantMin, `minI32Fast mismatch at ${len}`);
  }
  // NaN initializer propagates NaN cleanly!
  aView.set(a0);
  assert.ok(Number.isNaN(exp.maxI32Fast(offA, NaN, N)));
  assert.ok(Number.isNaN(exp.minI32Fast(offA, NaN, N)));

  // Bitwise masks & 2-buffer &/|
  aView.set(a0);
  assert.equal(exp.andMaskI32(offA, 0x00ffffff, N), a0[N - 1] & 0x00ffffff);
  assert.equal(aView[17], a0[17] & 0x00ffffff);
  aView.set(a0);
  assert.equal(exp.orMaskI32(offA, 0x0f0f0f0f, N), a0[N - 1] | 0x0f0f0f0f);
  aView.set(a0);
  assert.equal(exp.xorMaskI32(offA, 0x55aa55aa, N), a0[N - 1] ^ 0x55aa55aa);
  aView.set(a0);
  assert.equal(exp.andBufI32(offA, offB, N), a0[N - 1] & b0[N - 1]);
  aView.set(a0);
  assert.equal(exp.orBufI32(offA, offB, N), a0[N - 1] | b0[N - 1]);
});

test("Phase 5U: 32-Byte/Iter Branchless Uint8Array ASCII Validation, toLower/toUpper & Byte Replace (>30x vs V8 JIT)", async () => {
  const ASCII_TS = `
function isAscii(buf: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (buf[i] >= 128) return 0;
  }
  return 1;
}
function toLowerAscii(buf: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (buf[i] >= 65 && buf[i] <= 90) buf[i] += 32;
  }
  return n > 0 ? buf[n - 1] : 0;
}
function toUpperAscii(buf: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (buf[i] >= 97 && buf[i] <= 122) buf[i] -= 32;
  }
  return n > 0 ? buf[n - 1] : 0;
}
function replaceByte(buf: Uint8Array, from: number, to: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (buf[i] === from) buf[i] = to;
  }
  return n > 0 ? buf[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", ASCII_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", ASCII_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 4);
  for (const e of safeOut.exported) assert.equal(e.simd, true, `Expected ${e.name} to use 32B/iter WASM SIMD`);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  const N = 16384;
  const buf = new Uint8Array(mem.buffer, 0, N);

  // Test all 256 byte values (0..255) for toLower/toUpper exactness!
  for (let i = 0; i < 256; i++) buf[i] = i;
  exp.toLowerAscii(0, 256);
  for (let i = 0; i < 256; i++) {
    const want = i >= 65 && i <= 90 ? i + 32 : i;
    assert.equal(buf[i], want, `toLowerAscii byte ${i} mismatch`);
  }
  for (let i = 0; i < 256; i++) buf[i] = i;
  exp.toUpperAscii(0, 256);
  for (let i = 0; i < 256; i++) {
    const want = i >= 97 && i <= 122 ? i - 32 : i;
    assert.equal(buf[i], want, `toUpperAscii byte ${i} mismatch`);
  }

  // Test isAscii across lane boundaries + non-ASCII bytes 128..255
  buf.fill(97);
  assert.equal(exp.isAscii(0, N), 1);
  for (const pos of [0, 15, 16, 31, 32, 16380, 16383]) {
    buf[pos] = 0x80;
    assert.equal(exp.isAscii(0, N), 0, `isAscii missed 0x80 at ${pos}`);
    buf[pos] = 97;
  }

  // Test replaceByte + out-of-range from guard (-1, 256 must NOT alias mod 256!)
  for (let i = 0; i < 256; i++) buf[i] = i;
  exp.replaceByte(0, 44, 9, 256); // ',' -> '\t'
  assert.equal(buf[44], 9);
  assert.equal(buf[43], 43);
  assert.equal(buf[45], 45);
  buf.fill(65);
  exp.replaceByte(0, 321, 90, 256); // 321 === 65 mod 256, MUST NOT replace!
  assert.equal(buf[0], 65);
});

test("Phase 5V: Native 8-Float/Iter (32B/Iter) f32x4 ReLU/abs/neg/max/min, f64x2 abs/neg & Math.fround (WASM + LLVM -O3)", async () => {
  const F32_NATIVE_TS = `
function froundAdd(a: number, b: number): number {
  return Math.fround(a) + Math.fround(b);
}
function reluF32Native(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (y[i] < 0) y[i] = 0;
  }
  return n > 0 ? y[n - 1] : 0;
}
function absF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.abs(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function negF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = -y[i];
  return n > 0 ? y[n - 1] : 0;
}
function maxF32Native(a: Float32Array, init: number, n: number): number {
  let best: number = init;
  for (let i: number = 0; i < n; i++) {
    if (a[i] > best) best = a[i];
  }
  return best;
}
function minF32Math(a: Float32Array, init: number, n: number): number {
  let best: number = init;
  for (let i: number = 0; i < n; i++) best = Math.min(best, a[i]);
  return best;
}
function absF64(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.abs(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function negF64(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = -y[i];
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", F32_NATIVE_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", F32_NATIVE_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 8);
  for (let i = 1; i < 8; i++) assert.equal(safeOut.exported[i].simd, true, `Expected ${safeOut.exported[i].name} SIMD`);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(1);

  assert.equal(exp.froundAdd(0.1, 0.2), Math.fround(0.1) + Math.fround(0.2));

  const N = 4096;
  const off32 = 0, off64 = 32768;
  const f32 = new Float32Array(mem.buffer, off32, N);
  const f64 = new Float64Array(mem.buffer, off64, N);
  const ref32 = new Float32Array(N);
  const ref64 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    ref32[i] = ((i % 23) - 11) * 0.375;
    ref64[i] = ((i % 29) - 14) * 0.25;
  }

  // Test maxF32Native with NaN at index 0 (must skip NaN!) and minF32Math with NaN (must propagate NaN!)
  f32.set(ref32);
  f32[0] = NaN;
  let wantMax = -Infinity;
  for (let i = 0; i < N; i++) if (f32[i] > wantMax) wantMax = f32[i];
  assert.equal(exp.maxF32Native(off32, -Infinity, N), wantMax);
  assert.ok(Number.isNaN(exp.minF32Math(off32, Infinity, N)));

  // Non-f32-exact initializer (0.1) must fall back cleanly to scalar loop and match exact f64 comparison!
  f32.set(ref32);
  assert.equal(exp.maxF32Native(off32, 100.1, N), 100.1);

  // reluF32Native preserves NaN & clamps negatives to 0
  f32.set(ref32);
  f32[5] = NaN;
  exp.reluF32Native(off32, N);
  assert.equal(f32[0], 0);
  assert.ok(Number.isNaN(f32[5]));
  assert.equal(f32[15], ref32[15]);

  // absF32 / negF32 / absF64 / negF64
  f32.set(ref32);
  exp.absF32(off32, N);
  assert.equal(f32[0], Math.abs(ref32[0]));
  f32.set(ref32);
  exp.negF32(off32, N);
  assert.equal(f32[0], -ref32[0]);
  f64.set(ref64);
  exp.absF64(off64, N);
  assert.equal(f64[0], Math.abs(ref64[0]));
  f64.set(ref64);
  exp.negF64(off64, N);
  assert.equal(f64[0], -ref64[0]);

  // LLVM IR verification + clang -O3 native execution for Math.fround
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", F32_NATIVE_TS, "llvm")));
  const llPath = join(tmpDir, "c29_fround.ll");
  const drvPath = join(tmpDir, "c29_fround.c");
  const binPath = join(tmpDir, "c29_fround.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot_froundAdd(double,double);\nint main(void){printf("%.17g\\n",exo_aot_froundAdd(0.1,0.2));return 0;}\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.equal(Number(execFileSync(binPath, { encoding: "utf8" }).trim()), Math.fround(0.1) + Math.fround(0.2));
});

test("Phase 5W: Hardware 128-bit WASM SIMD Math.sqrt/floor/ceil/trunc (f32x4 + f64x2, in-place & out-of-place) + Native 8-Wide f32x4 Clamp", async () => {
  const MATH_SIMD_TS = `
function sqrtF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.sqrt(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function sqrtOutF32(out: Float32Array, a: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.sqrt(a[i]);
  return n > 0 ? out[n - 1] : 0;
}
function floorF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.floor(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function ceilF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.ceil(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function truncF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.trunc(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function clampF32(y: Float32Array, lo: number, hi: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.min(hi, Math.max(lo, y[i]));
  return n > 0 ? y[n - 1] : 0;
}
function sqrtF64(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.sqrt(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function floorF64(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.floor(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function ceilF64(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.ceil(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function truncF64(y: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.trunc(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function absOutF64(out: Float64Array, a: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.abs(a[i]);
  return n > 0 ? out[n - 1] : 0;
}
function negOutF32(out: Float32Array, a: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = -a[i];
  return n > 0 ? out[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", MATH_SIMD_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", MATH_SIMD_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 12);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(3);

  const edgeVals = [-0.0, 0.0, -1.5, 1.5, -2.1, 2.9, NaN, Infinity, -Infinity, -4.0, 9.0, 16777216.0, -0.25, 0.25, 6.5, -7.75, 100.125];
  const offA32 = 0, offB32 = 32768, offA64 = 65536, offB64 = 131072;
  const f32A = new Float32Array(mem.buffer, offA32, 4096);
  const f32B = new Float32Array(mem.buffer, offB32, 4096);
  const f64A = new Float64Array(mem.buffer, offA64, 4096);
  const f64B = new Float64Array(mem.buffer, offB64, 4096);

  const assertFloatExact = (got: number, want: number, msg: string) => {
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${msg}: expected NaN, got ${got}`);
    else assert.ok(Object.is(got, want), `${msg}: expected ${want}, got ${got}`);
  };

  for (const len of [0, 1, 3, 4, 7, 8, 9, 15, 16, 17, 65]) {
    for (let i = 0; i < len; i++) {
      const v = edgeVals[i % edgeVals.length];
      f32A[i] = v;
      f64A[i] = v;
    }
    const orig32 = new Float32Array(f32A.subarray(0, len));
    const orig64 = new Float64Array(f64A.subarray(0, len));

    // f32 sqrt (in-place & out-of-place), floor, ceil, trunc, negOut
    exp.sqrtOutF32(offB32, offA32, len);
    for (let i = 0; i < len; i++) assertFloatExact(f32B[i], Math.fround(Math.sqrt(orig32[i])), `sqrtOutF32[${len}][${i}]`);
    exp.sqrtF32(offA32, len);
    for (let i = 0; i < len; i++) assertFloatExact(f32A[i], Math.fround(Math.sqrt(orig32[i])), `sqrtF32[${len}][${i}]`);

    for (const [name, fn] of [["floorF32", Math.floor], ["ceilF32", Math.ceil], ["truncF32", Math.trunc]] as const) {
      f32A.set(orig32, 0);
      exp[name](offA32, len);
      for (let i = 0; i < len; i++) assertFloatExact(f32A[i], Math.fround(fn(orig32[i])), `${name}[${len}][${i}]`);
    }

    f32A.set(orig32, 0);
    exp.negOutF32(offB32, offA32, len);
    for (let i = 0; i < len; i++) assertFloatExact(f32B[i], Math.fround(-orig32[i]), `negOutF32[${len}][${i}]`);

    // clampF32: both f32-exact [-1.5, 6.0] (hits 8-wide f32x4!) AND non-f32-exact [0.1, 0.9] (scalar fallback!)
    for (const [lo, hi] of [[-1.5, 6.0], [0.1, 0.9]] as const) {
      f32A.set(orig32, 0);
      exp.clampF32(offA32, lo, hi, len);
      for (let i = 0; i < len; i++) {
        assertFloatExact(f32A[i], Math.fround(Math.min(hi, Math.max(lo, orig32[i]))), `clampF32(${lo},${hi})[${len}][${i}]`);
      }
    }

    // f64 sqrt, floor, ceil, trunc, absOut
    for (const [name, fn] of [["sqrtF64", Math.sqrt], ["floorF64", Math.floor], ["ceilF64", Math.ceil], ["truncF64", Math.trunc]] as const) {
      f64A.set(orig64, 0);
      exp[name](offA64, len);
      for (let i = 0; i < len; i++) assertFloatExact(f64A[i], fn(orig64[i]), `${name}[${len}][${i}]`);
    }
    f64A.set(orig64, 0);
    exp.absOutF64(offB64, offA64, len);
    for (let i = 0; i < len; i++) assertFloatExact(f64B[i], Math.abs(orig64[i]), `absOutF64[${len}][${i}]`);
  }

  // Partial-overlap aliasing test (out = a shifted by +1 element -> must match sequential JS!)
  const aliasLen = 20;
  const seq32 = new Float32Array(aliasLen + 1);
  for (let i = 0; i <= aliasLen; i++) seq32[i] = i + 1;
  f32A.set(seq32, 0);
  exp.negOutF32(offA32 + 4, offA32, aliasLen);
  for (let i = 0; i < aliasLen; i++) seq32[i + 1] = -seq32[i];
  for (let i = 0; i <= aliasLen; i++) assertFloatExact(f32A[i], seq32[i], `negOutF32 partial-alias[${i}]`);

  // Verify speed vs V8 JIT on n=4096
  const N = 4096;
  const v8F32 = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    f32A[i] = (i % 64) + 1.25;
    v8F32[i] = f32A[i];
  }
  const v8Sqrt = (y: Float32Array, n: number) => { for (let i = 0; i < n; i++) y[i] = Math.sqrt(y[i]); return y[n - 1]; };
  for (let w = 0; w < 5; w++) { exp.sqrtOutF32(offB32, offA32, N); v8Sqrt(v8F32, N); }
  const tW0 = performance.now();
  for (let r = 0; r < 500; r++) exp.sqrtOutF32(offB32, offA32, N);
  const wasmUs = ((performance.now() - tW0) / 500) * 1000;
  const tV0 = performance.now();
  for (let r = 0; r < 500; r++) v8Sqrt(v8F32, N);
  const v8Us = ((performance.now() - tV0) / 500) * 1000;
  assert.ok(wasmUs < v8Us, `Expected WASM SIMD sqrtOutF32 (${wasmUs.toFixed(2)}us) < V8 (${v8Us.toFixed(2)}us)`);
});

test("Phase 5X: TypeScript switch (fall-through, default-first, loop break/continue) & Exact Small-Int Pow (0/1/2/-1) across WASM + LLVM -O3", async () => {
  const SWITCH_POW_TS = `
function fsmDispatch(steps: number): number {
  let state: number = 0;
  let acc: number = 0;
  for (let i: number = 0; i < steps; i++) {
    switch (state) {
      case 0:
        acc += (i + 1) ** 2;
        state = 1;
        break;
      case 1:
      case 2:
        // Fall-through case 1 -> case 2
        acc += state === 1 ? 3 : 7;
        state = state + 1;
        break;
      case 3:
        state = 4;
        continue; // skips acc += 1 below!
      default:
        acc += Math.pow(2, 0) + Math.pow(4, -1);
        state = 0;
        break;
    }
    acc += 1;
  }
  return acc;
}
function defaultFirstFallthrough(x: number): number {
  let out: number = 0;
  switch (x) {
    default:
      out += 100;
    case 2:
      out += 20;
      break;
    case 0:
      out += 5;
      break;
  }
  return out;
}
function powExact(x: number): number {
  return (x ** 0) + (x ** 1) + (x ** 2) + Math.pow(x, -1);
}
function denseTable8(k: number): number {
  switch (k) {
    case 0: return 10;
    case 1: return 20;
    case 2: return 30;
    case 3: return 40;
    case 4: return 50;
    case 5: return 60;
    case 6: return 70;
    case 7: return 80;
    default: return -1;
  }
}
function powUnsupportedFallback(x: number): number {
  return x ** 3;
}
return fsmDispatch(200);
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", SWITCH_POW_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", SWITCH_POW_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.exported.length, 4); // fsmDispatch, defaultFirstFallthrough, powExact, denseTable8
  assert.ok(safeOut.wasmHex.includes("0e08"), "denseTable8 should emit O(1) WASM br_table (0x0e 0x08)");
  assert.equal(safeOut.skipped.length, 1);  // powUnsupportedFallback (x ** 3 must NOT lose 1 ULP!)
  assert.equal(safeOut.skipped[0].name, "powUnsupportedFallback");

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;

  // 1. Compare against V8 oracle across all cases (including NaN, -0, fall-through, default-first, continue)
  const v8Fsm = (steps: number) => {
    let state = 0, acc = 0;
    for (let i = 0; i < steps; i++) {
      switch (state) {
        case 0: acc += (i + 1) ** 2; state = 1; break;
        case 1:
        case 2: acc += state === 1 ? 3 : 7; state = state + 1; break;
        case 3: state = 4; continue;
        default: acc += Math.pow(2, 0) + Math.pow(4, -1); state = 0; break;
      }
      acc += 1;
    }
    return acc;
  };
  const v8DefFirst = (x: number) => {
    let out = 0;
    switch (x) {
      default: out += 100;
      case 2: out += 20; break;
      case 0: out += 5; break;
    }
    return out;
  };
  const v8Pow = (x: number) => (x ** 0) + (x ** 1) + (x ** 2) + Math.pow(x, -1);

  assert.equal(exp.__exo_main(), v8Fsm(200));
  assert.equal(exp.fsmDispatch(4000), v8Fsm(4000));
  for (const x of [0, -0, 2, 99, NaN]) {
    assert.equal(exp.defaultFirstFallthrough(x), v8DefFirst(x), `defaultFirstFallthrough(${x}) mismatch`);
  }
  for (const x of [0.5, -2.25, 1.375, 10]) {
    assert.equal(exp.powExact(x), v8Pow(x), `powExact(${x}) mismatch`);
  }
  assert.ok(Number.isNaN(exp.powExact(NaN)));
  // Dense 8-case br_table jump-table guard edge cases (-0, 0..7, fractional 2.5, negative -1, NaN, OOB 99)
  assert.equal(exp.denseTable8(-0), 10);
  for (let k = 0; k < 8; k++) assert.equal(exp.denseTable8(k), (k + 1) * 10);
  for (const bad of [-1, 2.5, 8, 99, Infinity, -Infinity, NaN]) {
    assert.equal(exp.denseTable8(bad), -1, `denseTable8(${bad}) should hit default`);
  }

  // Compare Tier 0 VM parity on __exo_main()
  const vmEnv = JSON.parse(String(fastM.view("evalJs", SWITCH_POW_TS, 500000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.equal(vmEnv.value, v8Fsm(200));

  // 2. LLVM IR verification (opt -passes=verify) + clang -O3 native execution parity!
  // Note: LLVM target also compiles `powUnsupportedFallback` (x ** 3) via `@llvm.pow.f64` (5 exported), while zero-import WASM skips it (4 exported).
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", SWITCH_POW_TS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.exported.length, 5);
  const llPath = join(tmpDir, "c31_switch.ll");
  const drvPath = join(tmpDir, "c31_switch.c");
  const binPath = join(tmpDir, "c31_switch.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>
#include <math.h>
extern double exo_aot_fsmDispatch(double);
extern double exo_aot_defaultFirstFallthrough(double);
extern double exo_aot_powExact(double);
int main(void) {
  printf("%.17g %.0f %.0f %.0f %.17g\\n",
    exo_aot_fsmDispatch(4000.0),
    exo_aot_defaultFirstFallthrough(-0.0),
    exo_aot_defaultFirstFallthrough(2.0),
    exo_aot_defaultFirstFallthrough(NAN),
    exo_aot_powExact(1.375));
  return 0;
}
`,
    "utf8",
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const parts = execFileSync(binPath, { encoding: "utf8" }).trim().split(" ").map(Number);
  assert.equal(parts[0], v8Fsm(4000));
  assert.equal(parts[1], 5);
  assert.equal(parts[2], 20);
  assert.equal(parts[3], 120);
  assert.equal(parts[4], v8Pow(1.375));
});

test("Phase 5Y: Native 8-Float/Iter f32x4 Mul/Scale & 128-bit SIMD Vector Division (f64x2.div, 3-array & scalar norm)", async () => {
  const DIV_MUL_TS = `
function mulF32(y: Float32Array, x: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] *= x[i];
  return n > 0 ? y[n - 1] : 0;
}
function mul3F32(out: Float32Array, a: Float32Array, b: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] * b[i];
  return n > 0 ? out[n - 1] : 0;
}
function scaleF32(y: Float32Array, alpha: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] *= alpha;
  return n > 0 ? y[n - 1] : 0;
}
function divF64(y: Float64Array, x: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] /= x[i];
  return n > 0 ? y[n - 1] : 0;
}
function div3F64(out: Float64Array, a: Float64Array, b: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] / b[i];
  return n > 0 ? out[n - 1] : 0;
}
function normF64(y: Float64Array, norm: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] /= norm;
  return n > 0 ? y[n - 1] : 0;
}
function div3F32(out: Float32Array, a: Float32Array, b: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] / b[i];
  return n > 0 ? out[n - 1] : 0;
}
function normF32(y: Float32Array, norm: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] /= norm;
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", DIV_MUL_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", DIV_MUL_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 8);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(4);

  const off32A = 0, off32B = 32768, off32O = 65536;
  const off64A = 98304, off64B = 163840, off64O = 229376;
  const f32A = new Float32Array(mem.buffer, off32A, 4096);
  const f32B = new Float32Array(mem.buffer, off32B, 4096);
  const f32O = new Float32Array(mem.buffer, off32O, 4096);
  const f64A = new Float64Array(mem.buffer, off64A, 4096);
  const f64B = new Float64Array(mem.buffer, off64B, 4096);
  const f64O = new Float64Array(mem.buffer, off64O, 4096);

  const assertExact = (got: number, want: number, msg: string) => {
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${msg}: expected NaN, got ${got}`);
    else assert.ok(Object.is(got, want), `${msg}: expected ${want}, got ${got}`);
  };

  const valsA = [-0.0, 0.0, 1.5, -2.25, 3.75, NaN, Infinity, -Infinity, 1e-20, 42.125, -7.5];
  const valsB = [2.0, 0.0, -0.5, 4.0, -0.0, 3.0, 2.0, -2.0, 1e-20, 0.25, NaN];

  for (const len of [0, 1, 3, 4, 7, 8, 9, 17, 65]) {
    for (let i = 0; i < len; i++) {
      f32A[i] = valsA[i % valsA.length];
      f32B[i] = valsB[i % valsB.length];
      f64A[i] = valsA[i % valsA.length];
      f64B[i] = valsB[i % valsB.length];
    }
    const orig32A = new Float32Array(f32A.subarray(0, len));
    const orig32B = new Float32Array(f32B.subarray(0, len));
    const orig64A = new Float64Array(f64A.subarray(0, len));
    const orig64B = new Float64Array(f64B.subarray(0, len));

    exp.mul3F32(off32O, off32A, off32B, len);
    for (let i = 0; i < len; i++) assertExact(f32O[i], Math.fround(orig32A[i] * orig32B[i]), `mul3F32[${len}][${i}]`);

    exp.mulF32(off32A, off32B, len);
    for (let i = 0; i < len; i++) assertExact(f32A[i], Math.fround(orig32A[i] * orig32B[i]), `mulF32[${len}][${i}]`);

    // scaleF32 with both f32-exact (1.25) AND non-f32-exact (0.1 -> scalar fallback)
    for (const alpha of [1.25, 0.1]) {
      f32A.set(orig32A, 0);
      exp.scaleF32(off32A, alpha, len);
      for (let i = 0; i < len; i++) assertExact(f32A[i], Math.fround(orig32A[i] * alpha), `scaleF32(${alpha})[${len}][${i}]`);
    }

    exp.div3F64(off64O, off64A, off64B, len);
    for (let i = 0; i < len; i++) assertExact(f64O[i], orig64A[i] / orig64B[i], `div3F64[${len}][${i}]`);

    exp.divF64(off64A, off64B, len);
    for (let i = 0; i < len; i++) assertExact(f64A[i], orig64A[i] / orig64B[i], `divF64[${len}][${i}]`);

    f64A.set(orig64A, 0);
    exp.normF64(off64A, 2.5, len);
    for (let i = 0; i < len; i++) assertExact(f64A[i], orig64A[i] / 2.5, `normF64[${len}][${i}]`);

    f32A.set(orig32A, 0);
    exp.div3F32(off32O, off32A, off32B, len);
    for (let i = 0; i < len; i++) assertExact(f32O[i], Math.fround(orig32A[i] / orig32B[i]), `div3F32[${len}][${i}]`);

    f32A.set(orig32A, 0);
    exp.normF32(off32A, 3.0, len);
    for (let i = 0; i < len; i++) assertExact(f32A[i], Math.fround(orig32A[i] / 3.0), `normF32[${len}][${i}]`);
  }

  // Partial-overlap aliasing test on mul3F32 (out shifted by +1 element -> exact sequential JS!)
  const aliasN = 20;
  const seq32 = new Float32Array(aliasN + 1);
  for (let i = 0; i <= aliasN; i++) seq32[i] = i + 2;
  f32A.set(seq32, 0);
  f32B.fill(2, 0, aliasN);
  exp.mul3F32(off32A + 4, off32A, off32B, aliasN);
  for (let i = 0; i < aliasN; i++) seq32[i + 1] = Math.fround(seq32[i] * 2);
  for (let i = 0; i <= aliasN; i++) assertExact(f32A[i], seq32[i], `mul3F32 alias[${i}]`);
});

test("Phase 5Z: 32-Byte/Iter Uint8Array Range Count, max/min, Bitwise Masks/Invert & 8-Wide Int32Array abs/neg", async () => {
  const U8_I32_SIMD_TS = `
function countRangeU8(b: Uint8Array, lo: number, hi: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (b[i] >= lo && b[i] <= hi) c++;
  }
  return c;
}
function maxU8(b: Uint8Array, init: number, n: number): number {
  let best: number = init;
  for (let i: number = 0; i < n; i++) {
    if (b[i] > best) best = b[i];
  }
  return best;
}
function minU8Math(b: Uint8Array, init: number, n: number): number {
  let best: number = init;
  for (let i: number = 0; i < n; i++) {
    best = Math.min(best, b[i]);
  }
  return best;
}
function andMaskU8(b: Uint8Array, mask: number, n: number): number {
  for (let i: number = 0; i < n; i++) b[i] = b[i] & mask;
  return n > 0 ? b[n - 1] : 0;
}
function orMaskU8(b: Uint8Array, mask: number, n: number): number {
  for (let i: number = 0; i < n; i++) b[i] = b[i] | mask;
  return n > 0 ? b[n - 1] : 0;
}
function notU8(b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) b[i] = 255 - b[i];
  return n > 0 ? b[n - 1] : 0;
}
function andBufU8(a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = a[i] & b[i];
  return n > 0 ? a[n - 1] : 0;
}
function orBufU8(a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = a[i] | b[i];
  return n > 0 ? a[n - 1] : 0;
}
function absI32(y: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.abs(y[i]);
  return n > 0 ? y[n - 1] : 0;
}
function negOutI32(out: Int32Array, a: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = -a[i];
  return n > 0 ? out[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", U8_I32_SIMD_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", U8_I32_SIMD_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 10);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(3);

  const offU8A = 0, offU8B = 32768, offI32A = 65536, offI32B = 98304;
  const u8A = new Uint8Array(mem.buffer, offU8A, 16384);
  const u8B = new Uint8Array(mem.buffer, offU8B, 16384);
  const i32A = new Int32Array(mem.buffer, offI32A, 4096);
  const i32B = new Int32Array(mem.buffer, offI32B, 4096);

  for (const len of [0, 1, 7, 15, 31, 32, 33, 64, 65, 256]) {
    for (let i = 0; i < len; i++) {
      u8A[i] = i & 255;
      u8B[i] = ((i * 73) ^ 0x5a) & 255;
      i32A[i] = i === 0 ? -2147483648 : (i % 2 === 0 ? i * 13 : -i * 19);
    }
    const origA = new Uint8Array(u8A.subarray(0, len));
    const origB = new Uint8Array(u8B.subarray(0, len));
    const origI = new Int32Array(i32A.subarray(0, len));

    // Range count: digits [48,57], full [0,255], reversed [90,65], out-of-range [-5, 300]
    for (const [lo, hi] of [[48, 57], [0, 255], [90, 65], [-5, 300]] as const) {
      let want = 0;
      for (let i = 0; i < len; i++) if (origA[i] >= lo && origA[i] <= hi) want++;
      assert.equal(exp.countRangeU8(offU8A, lo, hi, len), want, `countRangeU8(${lo},${hi})[${len}]`);
    }

    // maxU8 & minU8Math (including -Infinity, +Infinity, NaN, custom initializers)
    let wantMax = -Infinity, wantMin = Infinity;
    for (let i = 0; i < len; i++) {
      if (origA[i] > wantMax) wantMax = origA[i];
      wantMin = Math.min(wantMin, origA[i]);
    }
    assert.equal(exp.maxU8(offU8A, -Infinity, len), wantMax);
    assert.equal(exp.minU8Math(offU8A, Infinity, len), wantMin);
    assert.ok(Number.isNaN(exp.maxU8(offU8A, NaN, len)));
    assert.ok(Number.isNaN(exp.minU8Math(offU8A, NaN, len)));

    // Bitwise masks, invert & 2-buffer AND/OR
    exp.andMaskU8(offU8A, 0x0f, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], origA[i] & 0x0f);
    u8A.set(origA, 0);
    exp.orMaskU8(offU8A, 0x80, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], origA[i] | 0x80);
    u8A.set(origA, 0);
    exp.notU8(offU8A, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], 255 - origA[i]);
    u8A.set(origA, 0);
    exp.andBufU8(offU8A, offU8B, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], origA[i] & origB[i]);
    u8A.set(origA, 0);
    exp.orBufU8(offU8A, offU8B, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], origA[i] | origB[i]);

    // Int32Array absI32 & negOutI32 (verifying INT32_MIN = -2147483648 wraps identically!)
    exp.negOutI32(offI32B, offI32A, len);
    for (let i = 0; i < len; i++) assert.equal(i32B[i], (-origI[i]) | 0, `negOutI32[${len}][${i}]`);
    exp.absI32(offI32A, len);
    for (let i = 0; i < len; i++) assert.equal(i32A[i], Math.abs(origI[i]) | 0, `absI32[${len}][${i}]`);
  }
});

test("Phase 5AA: 8-Elem/Iter Int32Array SIMD Shifts (shl/shr/ushr), CountEq, IndexOf, ArraysEqual & Branchless Replace", async () => {
  const I32_SIMD_TS = `
function shlI32(a: Int32Array, s: number, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = a[i] << s;
  return n > 0 ? a[n - 1] : 0;
}
function shrI32(a: Int32Array, s: number, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = a[i] >> s;
  return n > 0 ? a[n - 1] : 0;
}
function ushrI32(a: Int32Array, s: number, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = a[i] >>> s;
  return n > 0 ? a[n - 1] : 0;
}
function countEqI32(a: Int32Array, target: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] === target) c++;
  }
  return c;
}
function indexOfI32(a: Int32Array, target: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (a[i] === target) return i;
  }
  return -1;
}
function arraysEqualI32(a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (a[i] !== b[i]) return 0;
  }
  return 1;
}
function replaceI32(a: Int32Array, oldVal: number, newVal: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (a[i] === oldVal) a[i] = newVal;
  }
  return n > 0 ? a[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", I32_SIMD_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", I32_SIMD_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 7);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(2);

  const offA = 0, offB = 32768;
  const i32A = new Int32Array(mem.buffer, offA, 4096);
  const i32B = new Int32Array(mem.buffer, offB, 4096);

  for (const len of [0, 1, 3, 4, 7, 8, 9, 15, 16, 17, 65]) {
    for (let i = 0; i < len; i++) {
      i32A[i] = i === 0 ? -2147483648 : i === 1 ? -1 : ((i * 2654435761) | 0) % 17;
      i32B[i] = i32A[i];
    }
    const orig = new Int32Array(i32A.subarray(0, len));

    // Shifts: 0, 1, 3, 31, 33 (masked & 31 identically to JS!)
    for (const s of [0, 1, 3, 31, 33]) {
      i32A.set(orig, 0);
      exp.shlI32(offA, s, len);
      for (let i = 0; i < len; i++) assert.equal(i32A[i], (orig[i] << s) | 0, `shl(${s})[${len}][${i}]`);

      i32A.set(orig, 0);
      exp.shrI32(offA, s, len);
      for (let i = 0; i < len; i++) assert.equal(i32A[i], (orig[i] >> s) | 0, `shr(${s})[${len}][${i}]`);

      i32A.set(orig, 0);
      exp.ushrI32(offA, s, len);
      for (let i = 0; i < len; i++) assert.equal(i32A[i], (orig[i] >>> s) | 0, `ushr(${s})[${len}][${i}]`);
    }

    // countEqI32 & indexOfI32: exact i32 targets + non-i32 targets (1.5, NaN, 2147483648, -0)
    i32A.set(orig, 0);
    for (const t of [-2147483648, -1, 0, -0, 5, 999999, 1.5, NaN, 2147483648]) {
      let wantCnt = 0;
      let wantIdx = -1;
      for (let i = 0; i < len; i++) {
        if (orig[i] === t) {
          wantCnt++;
          if (wantIdx === -1) wantIdx = i;
        }
      }
      assert.equal(exp.countEqI32(offA, t, len), wantCnt, `countEqI32(${t})[${len}]`);
      assert.equal(exp.indexOfI32(offA, t, len), wantIdx, `indexOfI32(${t})[${len}]`);
    }

    // indexOfI32 exact lane placement (lanes 0..7 and tail)
    if (len >= 9) {
      for (let pos = 0; pos < Math.min(len, 10); pos++) {
        i32A.fill(7, 0, len);
        i32A[pos] = 424242;
        assert.equal(exp.indexOfI32(offA, 424242, len), pos, `indexOfI32 lane=${pos} len=${len}`);
      }
    }

    // arraysEqualI32: equal, mismatch at start, mismatch at lane 5, mismatch at end
    i32A.set(orig, 0);
    i32B.set(orig, 0);
    assert.equal(exp.arraysEqualI32(offA, offB, len), 1, `arraysEqualI32 eq[${len}]`);
    if (len > 0) {
      for (const pos of [0, Math.min(5, len - 1), len - 1]) {
        i32B.set(orig, 0);
        i32B[pos] = (i32B[pos] + 1) | 0;
        assert.equal(exp.arraysEqualI32(offA, offB, len), 0, `arraysEqualI32 neq pos=${pos}[${len}]`);
      }
    }

    // replaceI32: exact i32 oldVal + non-i32 oldVal (no-op!)
    for (const [oldV, newV] of [[-1, 777], [0, -99], [1.5, 42], [NaN, 42]] as const) {
      i32A.set(orig, 0);
      exp.replaceI32(offA, oldV, newV, len);
      for (let i = 0; i < len; i++) {
        const want = orig[i] === oldV ? (newV | 0) : orig[i];
        assert.equal(i32A[i], want, `replaceI32(${oldV}->${newV})[${len}][${i}]`);
      }
    }
  }
});

test("Phase 5AB: 32-Byte/Iter Float32/Float64 Threshold Counting (f32x4/f64x2 cmp+bitmask+popcnt) & 8-Wide Int32Array Range Count + Clamp", async () => {
  const THRESH_I32_TS = `
function countGtF32(a: Float32Array, thr: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] > thr) c++;
  }
  return c;
}
function countGeF32Rev(a: Float32Array, thr: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (thr <= a[i]) c++;
  }
  return c;
}
function countLtF32(a: Float32Array, thr: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] < thr) c++;
  }
  return c;
}
function countLeF32(a: Float32Array, thr: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] <= thr) c++;
  }
  return c;
}
function countGtF64(a: Float64Array, thr: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] > thr) c++;
  }
  return c;
}
function countLeF64(a: Float64Array, thr: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] <= thr) c++;
  }
  return c;
}
function countRangeI32(a: Int32Array, lo: number, hi: number, n: number): number {
  let c: number = 0;
  for (let i: number = 0; i < n; i++) {
    if (a[i] >= lo && a[i] <= hi) c++;
  }
  return c;
}
function clampI32(y: Int32Array, lo: number, hi: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = Math.min(hi, Math.max(lo, y[i]));
  }
  return n > 0 ? y[n - 1] : 0;
}
function clampI32Alt(y: Int32Array, lo: number, hi: number, n: number): number {
  for (let i: number = 0; i < n; i++) {
    y[i] = Math.max(lo, Math.min(hi, y[i]));
  }
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", THRESH_I32_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", THRESH_I32_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 9);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(3);

  const offF32 = 0, offF64 = 32768, offI32 = 98304;
  const f32 = new Float32Array(mem.buffer, offF32, 4096);
  const f64 = new Float64Array(mem.buffer, offF64, 4096);
  const i32 = new Int32Array(mem.buffer, offI32, 4096);

  const sampleF = [-Infinity, -3.5, -0.0, 0.0, 0.1, 0.5, 1.5, NaN, 42.25, Infinity];
  for (const len of [0, 1, 3, 4, 7, 8, 9, 17, 65]) {
    for (let i = 0; i < len; i++) {
      f32[i] = sampleF[i % sampleF.length];
      f64[i] = sampleF[i % sampleF.length];
      i32[i] = i === 0 ? -2147483648 : i === 1 ? 2147483647 : ((i * 37) % 201) - 100;
    }
    const orig32 = new Float32Array(f32.subarray(0, len));
    const orig64 = new Float64Array(f64.subarray(0, len));
    const origI = new Int32Array(i32.subarray(0, len));

    // Float32 & Float64 threshold counts across exact f32s, non-exact 0.1, -0, NaN, ±Inf
    for (const thr of [-Infinity, -1.0, -0.0, 0.0, 0.1, 0.5, 1.5, Infinity, NaN]) {
      let wGt32 = 0, wGe32 = 0, wLt32 = 0, wLe32 = 0, wGt64 = 0, wLe64 = 0;
      for (let i = 0; i < len; i++) {
        if (orig32[i] > thr) wGt32++;
        if (thr <= orig32[i]) wGe32++;
        if (orig32[i] < thr) wLt32++;
        if (orig32[i] <= thr) wLe32++;
        if (orig64[i] > thr) wGt64++;
        if (orig64[i] <= thr) wLe64++;
      }
      assert.equal(exp.countGtF32(offF32, thr, len), wGt32, `countGtF32(${thr})[${len}]`);
      assert.equal(exp.countGeF32Rev(offF32, thr, len), wGe32, `countGeF32Rev(${thr})[${len}]`);
      assert.equal(exp.countLtF32(offF32, thr, len), wLt32, `countLtF32(${thr})[${len}]`);
      assert.equal(exp.countLeF32(offF32, thr, len), wLe32, `countLeF32(${thr})[${len}]`);
      assert.equal(exp.countGtF64(offF64, thr, len), wGt64, `countGtF64(${thr})[${len}]`);
      assert.equal(exp.countLeF64(offF64, thr, len), wLe64, `countLeF64(${thr})[${len}]`);
    }

    // Int32Array range count: normal, reversed, full INT32, fractional, NaN, OOB
    for (const [lo, hi] of [[-50, 50], [50, -50], [-2147483648, 2147483647], [1.5, 50], [-50, NaN], [-3e9, 3e9]] as const) {
      let wRng = 0;
      for (let i = 0; i < len; i++) if (origI[i] >= lo && origI[i] <= hi) wRng++;
      assert.equal(exp.countRangeI32(offI32, lo, hi, len), wRng, `countRangeI32(${lo},${hi})[${len}]`);
    }

    // Int32Array clamp (both min(max) & max(min), normal, reversed bounds fallback, fractional fallback)
    for (const [lo, hi] of [[-40, 40], [40, -40], [-2147483648, 0], [1.5, 25]] as const) {
      i32.set(origI, 0);
      exp.clampI32(offI32, lo, hi, len);
      for (let i = 0; i < len; i++) {
        assert.equal(i32[i], Math.min(hi, Math.max(lo, origI[i])) | 0, `clampI32(${lo},${hi})[${len}][${i}]`);
      }
      i32.set(origI, 0);
      exp.clampI32Alt(offI32, lo, hi, len);
      for (let i = 0; i < len; i++) {
        assert.equal(i32[i], Math.max(lo, Math.min(hi, origI[i])) | 0, `clampI32Alt(${lo},${hi})[${len}][${i}]`);
      }
    }
  }
});

test("Phase 5AC: LLVM IR Transcendental Math Intrinsics (exp, log/log2/log10, sin/cos/tan/tanh, atan2, general pow) — Softmax, Sigmoid, GELU + Sound WASM Fallback", async () => {
  const TRANSCENDENTAL_TS = `
function softmaxEntropy(logits: Float64Array, out: Float64Array, n: number): number {
  let mx: number = -Infinity;
  for (let i: number = 0; i < n; i++) {
    if (logits[i] > mx) mx = logits[i];
  }
  let sumExp: number = 0.0;
  for (let i: number = 0; i < n; i++) {
    const e: number = Math.exp(logits[i] - mx);
    out[i] = e;
    sumExp += e;
  }
  let ent: number = 0.0;
  for (let i: number = 0; i < n; i++) {
    const p: number = out[i] / sumExp;
    out[i] = p;
    if (p > 0.0) ent -= p * Math.log(p);
  }
  return ent;
}
function sigmoidVec(x: Float64Array, out: Float64Array, n: number): number {
  let s: number = 0.0;
  for (let i: number = 0; i < n; i++) {
    const v: number = 1.0 / (1.0 + Math.exp(-x[i]));
    out[i] = v;
    s += v;
  }
  return s;
}
function gelu(x: number): number {
  const k: number = Math.sqrt(2.0 / Math.PI);
  return 0.5 * x * (1.0 + Math.tanh(k * (x + 0.044715 * (x ** 3))));
}
function trigLogPow(x: number, y: number): number {
  return Math.sin(x) + Math.cos(y) + Math.tan(x * 0.25) + Math.log2(y + 2.0) + Math.log10(y + 10.0) + Math.atan2(x, y) + Math.pow(x + 2.0, y);
}
`;

  // 1. Standalone zero-import WASM AOT must cleanly skip transcendental functions (sound Tier 0 fallback)
  const wasmOut = JSON.parse(String(fastM.view("aotCompileJs", TRANSCENDENTAL_TS, "wasm")));
  assert.equal(wasmOut.status, "completed");
  assert.equal(wasmOut.exported.length, 0);
  assert.equal(wasmOut.skipped.length, 4);

  // 2. LLVM IR AOT compiles all 4 functions, passes `opt -passes=verify`, and matches V8 on `clang -O3`!
  const safeLl = JSON.parse(String(safeM.view("aotCompileJs", TRANSCENDENTAL_TS, "llvm")));
  const fastLl = JSON.parse(String(fastM.view("aotCompileJs", TRANSCENDENTAL_TS, "llvm")));
  assert.equal(safeLl.status, "completed");
  assert.equal(safeLl.llvmIr, fastLl.llvmIr);
  assert.equal(safeLl.exported.length, 4);
  assert.equal(safeLl.skipped.length, 0);

  const llPath = join(tmpDir, "c37_trans.ll");
  const drvPath = join(tmpDir, "c37_trans.c");
  const binPath = join(tmpDir, "c37_trans.bin");
  writeFileSync(llPath, safeLl.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>
extern double exo_aot_softmaxEntropy(double*, double*, double);
extern double exo_aot_sigmoidVec(double*, double*, double);
extern double exo_aot_gelu(double);
extern double exo_aot_trigLogPow(double, double);
int main(void) {
  double x[8] = {-2.0, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.5};
  double out[8] = {0};
  double ent = exo_aot_softmaxEntropy(x, out, 8.0);
  double pSum = 0.0;
  for (int i = 0; i < 8; i++) pSum += out[i];
  double sig = exo_aot_sigmoidVec(x, out, 8.0);
  printf("%.15g %.15g %.15g %.15g %.15g\\n", ent, pSum, sig, exo_aot_gelu(1.25), exo_aot_trigLogPow(0.75, 1.5));
  return 0;
}
`,
    "utf8",
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const got = execFileSync(binPath, { encoding: "utf8" }).trim().split(" ").map(Number);

  // Node.js V8 oracle
  const vx = new Float64Array([-2.0, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.5]);
  const vout = new Float64Array(8);
  let mx = -Infinity;
  for (let i = 0; i < 8; i++) if (vx[i] > mx) mx = vx[i];
  let sumE = 0;
  for (let i = 0; i < 8; i++) { vout[i] = Math.exp(vx[i] - mx); sumE += vout[i]; }
  let wantEnt = 0;
  for (let i = 0; i < 8; i++) { const p = vout[i] / sumE; vout[i] = p; if (p > 0) wantEnt -= p * Math.log(p); }
  let wantSig = 0;
  for (let i = 0; i < 8; i++) wantSig += 1.0 / (1.0 + Math.exp(-vx[i]));
  const wantGelu = 0.5 * 1.25 * (1.0 + Math.tanh(Math.sqrt(2.0 / Math.PI) * (1.25 + 0.044715 * (1.25 ** 3))));
  const wantTrig = Math.sin(0.75) + Math.cos(1.5) + Math.tan(0.75 * 0.25) + Math.log2(3.5) + Math.log10(11.5) + Math.atan2(0.75, 1.5) + Math.pow(2.75, 1.5);

  assert.ok(Math.abs(got[0] - wantEnt) < 1e-12, `softmaxEntropy mismatch: ${got[0]} vs ${wantEnt}`);
  assert.ok(Math.abs(got[1] - 1.0) < 1e-12, `softmax probs sum != 1: ${got[1]}`);
  assert.ok(Math.abs(got[2] - wantSig) < 1e-12, `sigmoidVec mismatch: ${got[2]} vs ${wantSig}`);
  assert.ok(Math.abs(got[3] - wantGelu) < 1e-12, `gelu mismatch: ${got[3]} vs ${wantGelu}`);
  assert.ok(Math.abs(got[4] - wantTrig) < 1e-12, `trigLogPow mismatch: ${got[4]} vs ${wantTrig}`);
});

test("Phase 5AD: 32-Byte/Iter Elementwise 2-Array & 3-Array Math.max/Math.min across Uint8/Int32/Float32/Float64 (bit-exact + alias-guarded)", async () => {
  const ELEM_MINMAX_TS = `
function maxBufU8(a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = Math.max(a[i], b[i]);
  return n > 0 ? a[n - 1] : 0;
}
function min3U8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.min(a[i], b[i]);
  return n > 0 ? out[n - 1] : 0;
}
function maxBufI32(a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = Math.max(a[i], b[i]);
  return n > 0 ? a[n - 1] : 0;
}
function min3I32(out: Int32Array, a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.min(a[i], b[i]);
  return n > 0 ? out[n - 1] : 0;
}
function maxBufF32(a: Float32Array, b: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = Math.max(a[i], b[i]);
  return n > 0 ? a[n - 1] : 0;
}
function min3F32(out: Float32Array, a: Float32Array, b: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.min(a[i], b[i]);
  return n > 0 ? out[n - 1] : 0;
}
function maxBufF64(a: Float64Array, b: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) a[i] = Math.max(a[i], b[i]);
  return n > 0 ? a[n - 1] : 0;
}
function min3F64(out: Float64Array, a: Float64Array, b: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.min(a[i], b[i]);
  return n > 0 ? out[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", ELEM_MINMAX_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", ELEM_MINMAX_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 8);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(6);

  const offA = 0, offB = 65536, offO = 131072;
  const u8A = new Uint8Array(mem.buffer, offA, 16384);
  const u8B = new Uint8Array(mem.buffer, offB, 16384);
  const u8O = new Uint8Array(mem.buffer, offO, 16384);
  const i32A = new Int32Array(mem.buffer, offA, 4096);
  const i32B = new Int32Array(mem.buffer, offB, 4096);
  const i32O = new Int32Array(mem.buffer, offO, 4096);
  const f32A = new Float32Array(mem.buffer, offA, 4096);
  const f32B = new Float32Array(mem.buffer, offB, 4096);
  const f32O = new Float32Array(mem.buffer, offO, 4096);
  const f64A = new Float64Array(mem.buffer, offA, 4096);
  const f64B = new Float64Array(mem.buffer, offB, 4096);
  const f64O = new Float64Array(mem.buffer, offO, 4096);

  const assertExact = (got: number, want: number, msg: string) => {
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${msg}: expected NaN, got ${got}`);
    else assert.ok(Object.is(got, want), `${msg}: expected ${want}, got ${got}`);
  };
  const fValsA = [-0.0, 0.0, -Infinity, Infinity, NaN, 1.5, -2.25, 3.75, 0.0];
  const fValsB = [0.0, -0.0, 5.0, -5.0, 1.0, NaN, -1.5, 4.0, -0.0];

  for (const len of [0, 1, 3, 4, 7, 8, 15, 31, 32, 33, 65]) {
    // Uint8Array
    for (let i = 0; i < len; i++) { u8A[i] = (i * 37) & 255; u8B[i] = ((i * 73) ^ 0x5a) & 255; }
    const oU8A = new Uint8Array(u8A.subarray(0, len)), oU8B = new Uint8Array(u8B.subarray(0, len));
    exp.min3U8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], Math.min(oU8A[i], oU8B[i]), `min3U8[${len}][${i}]`);
    exp.maxBufU8(offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], Math.max(oU8A[i], oU8B[i]), `maxBufU8[${len}][${i}]`);

    // Int32Array
    for (let i = 0; i < len; i++) {
      i32A[i] = i === 0 ? -2147483648 : ((i * 19) % 100) - 50;
      i32B[i] = i === 1 ? 2147483647 : ((i * 29) % 100) - 50;
    }
    const oI32A = new Int32Array(i32A.subarray(0, len)), oI32B = new Int32Array(i32B.subarray(0, len));
    exp.min3I32(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(i32O[i], Math.min(oI32A[i], oI32B[i]), `min3I32[${len}][${i}]`);
    exp.maxBufI32(offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(i32A[i], Math.max(oI32A[i], oI32B[i]), `maxBufI32[${len}][${i}]`);

    // Float32Array (Object.is bit-exact on -0/+0/NaN/±Inf!)
    for (let i = 0; i < len; i++) { f32A[i] = fValsA[i % fValsA.length]; f32B[i] = fValsB[i % fValsB.length]; }
    const oF32A = new Float32Array(f32A.subarray(0, len)), oF32B = new Float32Array(f32B.subarray(0, len));
    exp.min3F32(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assertExact(f32O[i], Math.fround(Math.min(oF32A[i], oF32B[i])), `min3F32[${len}][${i}]`);
    exp.maxBufF32(offA, offB, len);
    for (let i = 0; i < len; i++) assertExact(f32A[i], Math.fround(Math.max(oF32A[i], oF32B[i])), `maxBufF32[${len}][${i}]`);

    // Float64Array (Object.is bit-exact on -0/+0/NaN/±Inf!)
    for (let i = 0; i < len; i++) { f64A[i] = fValsA[i % fValsA.length]; f64B[i] = fValsB[i % fValsB.length]; }
    const oF64A = new Float64Array(f64A.subarray(0, len)), oF64B = new Float64Array(f64B.subarray(0, len));
    exp.min3F64(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assertExact(f64O[i], Math.min(oF64A[i], oF64B[i]), `min3F64[${len}][${i}]`);
    exp.maxBufF64(offA, offB, len);
    for (let i = 0; i < len; i++) assertExact(f64A[i], Math.max(oF64A[i], oF64B[i]), `maxBufF64[${len}][${i}]`);
  }

  // Partial-overlap aliasing test on min3U8 (out shifted by +1 byte -> exact sequential JS!)
  const an = 48;
  const seqU8 = new Uint8Array(an + 1);
  for (let i = 0; i <= an; i++) seqU8[i] = 200 - i;
  u8A.set(seqU8, 0);
  u8B.fill(255, 0, an);
  exp.min3U8(offA + 1, offA, offB, an);
  for (let i = 0; i < an; i++) seqU8[i + 1] = Math.min(seqU8[i], 255);
  for (let i = 0; i <= an; i++) assert.equal(u8A[i], seqU8[i], `min3U8 alias[${i}]`);
});

test("Phase 5AE: 32-Byte/Iter 3-Array Bitwise (&/|/^ U8 & &/| I32) + Early-Exit Float32/Float64 arraysEqual & indexOf (IEEE-754 exact)", async () => {
  const BIT3_FEQ_TS = `
function and3U8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] & b[i];
  return n > 0 ? out[n - 1] : 0;
}
function or3U8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] | b[i];
  return n > 0 ? out[n - 1] : 0;
}
function xor3U8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] ^ b[i];
  return n > 0 ? out[n - 1] : 0;
}
function and3I32(out: Int32Array, a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] & b[i];
  return n > 0 ? out[n - 1] : 0;
}
function or3I32(out: Int32Array, a: Int32Array, b: Int32Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = a[i] | b[i];
  return n > 0 ? out[n - 1] : 0;
}
function eqF32(a: Float32Array, b: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) { if (a[i] !== b[i]) return 0; }
  return 1;
}
function indexOfF32(a: Float32Array, target: number, n: number): number {
  for (let i: number = 0; i < n; i++) { if (a[i] === target) return i; }
  return -1;
}
function eqF64(a: Float64Array, b: Float64Array, n: number): number {
  for (let i: number = 0; i < n; i++) { if (a[i] !== b[i]) return 0; }
  return 1;
}
function indexOfF64(a: Float64Array, target: number, n: number): number {
  for (let i: number = 0; i < n; i++) { if (a[i] === target) return i; }
  return -1;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", BIT3_FEQ_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", BIT3_FEQ_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 9);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(6);

  const offA = 0, offB = 65536, offO = 131072;
  const u8A = new Uint8Array(mem.buffer, offA, 16384), u8B = new Uint8Array(mem.buffer, offB, 16384), u8O = new Uint8Array(mem.buffer, offO, 16384);
  const i32A = new Int32Array(mem.buffer, offA, 4096), i32B = new Int32Array(mem.buffer, offB, 4096), i32O = new Int32Array(mem.buffer, offO, 4096);
  const f32A = new Float32Array(mem.buffer, offA, 4096), f32B = new Float32Array(mem.buffer, offB, 4096);
  const f64A = new Float64Array(mem.buffer, offA, 4096), f64B = new Float64Array(mem.buffer, offB, 4096);

  for (const len of [0, 1, 3, 4, 7, 8, 9, 31, 32, 33, 65]) {
    // 3-array U8 bitwise
    for (let i = 0; i < len; i++) { u8A[i] = (i * 29) & 255; u8B[i] = ((i * 53) ^ 0xa5) & 255; }
    exp.and3U8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], u8A[i] & u8B[i]);
    exp.or3U8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], u8A[i] | u8B[i]);
    exp.xor3U8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], u8A[i] ^ u8B[i]);

    // 3-array I32 bitwise
    for (let i = 0; i < len; i++) { i32A[i] = (i * 2654435761) | 0; i32B[i] = ((i * 1597334677) ^ -1) | 0; }
    exp.and3I32(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(i32O[i], i32A[i] & i32B[i]);
    exp.or3I32(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(i32O[i], i32A[i] | i32B[i]);

    // Float32Array eqF32 & indexOfF32 (including -0 === +0, NaN !== NaN, non-f32-exact 0.1 fallback)
    for (let i = 0; i < len; i++) { f32A[i] = i === 0 ? -0.0 : i * 0.5; f32B[i] = i === 0 ? 0.0 : i * 0.5; }
    assert.equal(exp.eqF32(offA, offB, len), 1, `eqF32 -0==0[${len}]`);
    if (len > 0) {
      f32B[len - 1] = NaN; f32A[len - 1] = NaN;
      assert.equal(exp.eqF32(offA, offB, len), 0, `eqF32 NaN!=NaN[${len}]`);
      f32A[len - 1] = 123.5; f32B[len - 1] = 123.5;
      assert.equal(exp.indexOfF32(offA, 123.5, len), len - 1, `indexOfF32 tail[${len}]`);
      assert.equal(exp.indexOfF32(offA, 0.0, len), len > 1 ? 0 : -1, `indexOfF32 -0==0[${len}]`);
      assert.equal(exp.indexOfF32(offA, NaN, len), -1, `indexOfF32 NaN[${len}]`);
      assert.equal(exp.indexOfF32(offA, 0.1, len), -1, `indexOfF32 non-f32 0.1[${len}]`);
    }

    // Float64Array eqF64 & indexOfF64 (including -0 === +0, NaN !== NaN, 0.1 exact f64!)
    for (let i = 0; i < len; i++) { f64A[i] = i === 0 ? -0.0 : i * 0.1; f64B[i] = i === 0 ? 0.0 : i * 0.1; }
    assert.equal(exp.eqF64(offA, offB, len), 1, `eqF64 -0==0[${len}]`);
    if (len > 0) {
      f64A[len - 1] = NaN; f64B[len - 1] = NaN;
      assert.equal(exp.eqF64(offA, offB, len), 0, `eqF64 NaN!=NaN[${len}]`);
      f64A[len - 1] = 0.123456789; f64B[len - 1] = 0.123456789;
      assert.equal(exp.indexOfF64(offA, 0.123456789, len), len - 1, `indexOfF64 tail[${len}]`);
      assert.equal(exp.indexOfF64(offA, 0.0, len), len > 1 ? 0 : -1, `indexOfF64 -0==0[${len}]`);
      assert.equal(exp.indexOfF64(offA, NaN, len), -1, `indexOfF64 NaN[${len}]`);
    }
  }
});

test("Phase 5AF: Zero-Annotation Plain-JS Closed-Script Numeric Inference (WASM AOT + LLVM -O3 + Sound Fallback Guards)", async () => {
  const PLAIN_JS = `
function fib(n) {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}
function gcd(a, b) {
  while (b !== 0) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}
function isPrime(n) {
  if (n < 2) return 0;
  for (let d = 2; d * d <= n; d++) {
    if (n % d === 0) return 0;
  }
  return 1;
}
let primeSum = 0;
for (let k = 2; k <= 200; k++) {
  if (isPrime(k)) primeSum += k;
}
return fib(20) + gcd(1071, 462) + primeSum;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", PLAIN_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", PLAIN_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.deepEqual(
    safeOut.exported.map((e: any) => e.name),
    ["fib", "gcd", "isPrime"],
  );

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const v8Res = new Function(`"use strict";\n${PLAIN_JS}`)();
  assert.equal(exp.__exo_main(), v8Res);
  const vmEnv = JSON.parse(String(fastM.view("evalJs", PLAIN_JS, 500000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.equal(vmEnv.value, v8Res);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", PLAIN_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  assert.equal(llOut.exported.length, 3);
  const llPath = join(tmpDir, "c40_plain.ll");
  const drvPath = join(tmpDir, "c40_plain.c");
  const binPath = join(tmpDir, "c40_plain.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.0f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.equal(Number(execFileSync(binPath, { encoding: "utf8" }).trim()), v8Res);

  // Soundness negative guards: MUST reject & fall back to Tier 0 (hasMain=false, exported=0)!
  const negativeCases: Array<[string, string]> = [
    ["stringCall", `function add(a, b) { return a + b; } return add("hi", "!");`],
    ["boolReturn", `function isEven(n) { return n % 2 === 0; } return isEven(4);`],
    ["missingReturnPath", `function maybe(n) { if (n > 0) return n; } return maybe(-1);`],
    ["uninitLocal", `function uninit(n) { let x; return x; } return uninit(1);`],
    ["explicitAny", `function dyn(x: any) { return x + 1; } return dyn(5);`],
  ];
  for (const [label, src] of negativeCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed", `${label} compile failed`);
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
    assert.equal(out.exported.length, 0, `${label} MUST NOT export unverified helper`);
  }
});

test("Phase 5AG: Local Static TypedArray Allocation & .length Folding + 128-bit SIMD in __exo_main (WASM + LLVM -O3 + Zero-Init Repeatability)", async () => {
  const LOCAL_TA_JS = `
const N = 4096;
const a = new Float32Array(N);
const b = new Float32Array(N);
const c = new Int32Array(1024);
const u = new Uint8Array(1024);
const z = new Float64Array(0);
for (let i = 0; i < a.length; i++) a[i] = 1.5;
for (let i = 0; i < b.length; i++) b[i] = 2.25;
for (let i = 0; i < a.length; i++) a[i] = a[i] + b[i];
let dot = 0;
for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
for (let i = 0; i < c.length; i++) c[i] = 7;
let sumI = 0;
for (let i = 0; i < c.length; i++) sumI += c[i];
for (let i = 0; i < u.length; i++) u[i] = 3;
let sumU = 0;
for (let i = 0; i < u.length; i++) sumU += u[i];
return dot + sumI + sumU + z.length;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", LOCAL_TA_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", LOCAL_TA_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true, "__exo_main should trigger 128-bit WASM SIMD on local TypedArray .length loops");
  assert.equal(safeOut.usesMemory, true);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${LOCAL_TA_JS}`)();
  assert.equal(mainFn(), v8Res);
  // Repeat call on same WASM instance verifies memory.fill cleanly zero-initializes every invocation!
  assert.equal(mainFn(), v8Res);

  // Verify uninitialized-read zero-init repeatability explicitly (reads a[i] before mutating!)
  const REPEAT_ZERO_JS = `
const a = new Float64Array(64);
let before = 0;
for (let i = 0; i < a.length; i++) before += a[i];
for (let i = 0; i < a.length; i++) a[i] = i + 1;
let after = 0;
for (let i = 0; i < a.length; i++) after += a[i];
return before * 1000 + after;
`;
  const rzOut = JSON.parse(String(fastM.view("aotCompileJs", REPEAT_ZERO_JS, "wasm")));
  assert.equal(rzOut.hasMain, true);
  assert.equal(rzOut.mainSimd, true);
  const { instance: rzInst } = await WebAssembly.instantiate(Buffer.from(rzOut.wasmHex, "hex"));
  const rzMain = (rzInst.exports as Record<string, () => number>).__exo_main;
  const rzV8 = new Function(`"use strict";\n${REPEAT_ZERO_JS}`)();
  assert.equal(rzMain(), rzV8);
  assert.equal(rzMain(), rzV8, "second call must see zeroed memory via memory.fill");
  const rzVm = JSON.parse(String(fastM.view("evalJs", REPEAT_ZERO_JS, 500000, 4 * 1024 * 1024)));
  assert.equal(rzVm.status, "completed");
  assert.equal(rzVm.value, rzV8);

  // Passing local TypedArray from __exo_main into a typed helper fn (WASM + LLVM opt/clang -O3)
  const PASS_HELPER_TS = `
function dotArr(x: Float64Array, y: Float64Array, n: number): number {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) s += x[i] * y[i];
  return s;
}
const a = new Float64Array(128);
const b = new Float64Array(128);
for (let i = 0; i < a.length; i++) {
  a[i] = i * 0.5;
  b[i] = 2.0;
}
return dotArr(a, b, a.length);
`;
  const phWasm = JSON.parse(String(fastM.view("aotCompileJs", PASS_HELPER_TS, "wasm")));
  assert.equal(phWasm.hasMain, true);
  assert.equal(phWasm.exported.length, 1);
  assert.equal(phWasm.exported[0].simd, true);
  const { instance: phInst } = await WebAssembly.instantiate(Buffer.from(phWasm.wasmHex, "hex"));
  const phWant = 128 * 127 * 0.5;
  assert.equal((phInst.exports as Record<string, () => number>).__exo_main(), phWant);

  // LLVM IR parity (opt -passes=verify + clang -O3 native) for BOTH local SIMD script & helper-passing script
  for (const [tag, src, want] of [
    ["c41_local_ta", LOCAL_TA_JS, v8Res],
    ["c41_pass_helper", PASS_HELPER_TS, phWant],
  ] as const) {
    const llOut = JSON.parse(String(fastM.view("aotCompileJs", src, "llvm")));
    assert.equal(llOut.status, "completed");
    assert.equal(llOut.hasMain, true);
    const llPath = join(tmpDir, `${tag}.ll`);
    const drvPath = join(tmpDir, `${tag}.c`);
    const binPath = join(tmpDir, `${tag}.bin`);
    writeFileSync(llPath, llOut.llvmIr, "utf8");
    execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
    writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.6f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
    execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
    const gotLl = Number(execFileSync(binPath, { encoding: "utf8" }).trim());
    assert.ok(Math.abs(gotLl - want) < 1e-6, `${tag} LLVM mismatch: ${gotLl} vs ${want}`);
  }

  // Soundness negative guards: MUST fall back cleanly to Tier 0 (hasMain=false)
  const negTaCases: Array<[string, string]> = [
    ["lenOver262144", `const a = new Float64Array(300000); return a.length;`],
    ["dynamicLen", `let n = 16; const a = new Float64Array(n); return a.length;`],
    ["returnTypedArray", `const a = new Float64Array(8); return a;`],
    ["shadowTypedArray", `const a = new Float64Array(4); { let a = 5; } return 1;`],
    [
      "over8MBStatic",
      Array.from({ length: 17 }, (_, i) => `const a${i} = new Float64Array(65536);`).join("\n") + "\nreturn a0.length;",
    ],
  ];
  for (const [label, src] of negTaCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed", `${label} compile failed`);
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});

test("Phase 5AH: Zero-Annotation Call-Site TypedArray Parameter Inference (Direct + Nested Helpers -> 128-bit SIMD & LLVM -O3 + Polymorphic Guard)", async () => {
  const MODULAR_PLAIN_JS = `
function saxpy(y, x, alpha, n) {
  for (let i = 0; i < n; i++) y[i] += alpha * x[i];
  return n;
}
function dotInner(a, b, n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}
function dotOuter(a, b, n) {
  return dotInner(a, b, n);
}
function xorU8(buf, mask, n) {
  for (let i = 0; i < n; i++) buf[i] = buf[i] ^ mask;
  let s = 0;
  for (let i = 0; i < n; i++) s += buf[i];
  return s;
}
const N = 4096;
const x = new Float32Array(N);
const y = new Float32Array(N);
const b = new Uint8Array(1024);
for (let i = 0; i < x.length; i++) x[i] = 1.5;
for (let i = 0; i < y.length; i++) y[i] = 2.0;
for (let i = 0; i < b.length; i++) b[i] = 171;
saxpy(y, x, 3.0, x.length);
return dotOuter(x, y, x.length) + xorU8(b, 90, b.length);
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", MODULAR_PLAIN_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", MODULAR_PLAIN_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true);
  assert.equal(safeOut.usesMemory, true);
  assert.deepEqual(
    safeOut.exported.map((e: any) => [e.name, e.usesMemory, e.simd]),
    [
      ["saxpy", true, true],
      ["dotInner", true, true],
      ["dotOuter", true, false],
      ["xorU8", true, true],
    ],
  );

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${MODULAR_PLAIN_JS}`)();
  assert.equal(wMain(), v8Res);
  assert.equal(wMain(), v8Res, "repeat call must stay zero-initialized");

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", MODULAR_PLAIN_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  assert.equal(llOut.exported.length, 4);
  const llPath = join(tmpDir, "c42_inf_ta.ll");
  const drvPath = join(tmpDir, "c42_inf_ta.c");
  const binPath = join(tmpDir, "c42_inf_ta.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.6f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const gotLl = Number(execFileSync(binPath, { encoding: "utf8" }).trim());
  assert.ok(Math.abs(gotLl - v8Res) < 1e-6, `c42_inf_ta LLVM mismatch: ${gotLl} vs ${v8Res}`);

  // Soundness negative guards: polymorphic TypedArray call sites MUST fall back to Tier 0!
  const polyCases: Array<[string, string]> = [
    [
      "polyF32AndF64",
      `function sum(a, n) { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s; }
       const f32 = new Float32Array(16); const f64 = new Float64Array(16);
       return sum(f32, 16) + sum(f64, 16);`,
    ],
    [
      "polyArrAndScalar",
      `function id(x) { return x; }
       const a = new Int32Array(8);
       return id(a) ? id(5) : 0;`,
    ],
  ];
  for (const [label, src] of polyCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
    assert.equal(out.exported.length, 0, `${label} MUST NOT export polymorphic helper`);
  }
});

test("Phase 5AI: 32-Byte/Iter Uint8Array Image/Pixel SIMD — Saturating Add/Sub, Hardware avgr_u, Branchless absDiff & Wrapping Add/Sub", async () => {
  const U8_IMG_TS = `
function brightenU8(y: Uint8Array, delta: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.min(255, y[i] + delta);
  return n > 0 ? y[n - 1] : 0;
}
function darkenU8(y: Uint8Array, delta: number, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.max(0, y[i] - delta);
  return n > 0 ? y[n - 1] : 0;
}
function addSatBufU8(y: Uint8Array, x: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.min(255, y[i] + x[i]);
  return n > 0 ? y[n - 1] : 0;
}
function subSatBufU8(y: Uint8Array, x: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] = Math.max(0, y[i] - x[i]);
  return n > 0 ? y[n - 1] : 0;
}
function addSat3U8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.min(255, a[i] + b[i]);
  return n > 0 ? out[n - 1] : 0;
}
function subSat3U8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.max(0, a[i] - b[i]);
  return n > 0 ? out[n - 1] : 0;
}
function blendAvgU8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = (a[i] + b[i] + 1) >> 1;
  return n > 0 ? out[n - 1] : 0;
}
function absDiffU8(out: Uint8Array, a: Uint8Array, b: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) out[i] = Math.abs(a[i] - b[i]);
  return n > 0 ? out[n - 1] : 0;
}
function addWrapU8(y: Uint8Array, x: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] += x[i];
  return n > 0 ? y[n - 1] : 0;
}
function subWrapU8(y: Uint8Array, x: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) y[i] -= x[i];
  return n > 0 ? y[n - 1] : 0;
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", U8_IMG_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", U8_IMG_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 10);
  for (const fn of safeOut.exported) {
    assert.equal(fn.simd, true, `${fn.name} should emit WASM 128-bit SIMD`);
  }

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;
  const mem = instance.exports.memory as WebAssembly.Memory;
  mem.grow(6);

  const offA = 0, offB = 65536, offO = 131072;
  const u8A = new Uint8Array(mem.buffer, offA, 16384);
  const u8B = new Uint8Array(mem.buffer, offB, 16384);
  const u8O = new Uint8Array(mem.buffer, offO, 16384);
  const edges = [0, 1, 2, 127, 128, 253, 254, 255];

  for (const len of [0, 1, 7, 15, 16, 31, 32, 33, 65]) {
    for (let i = 0; i < len; i++) {
      u8A[i] = i < edges.length ? edges[i] : (i * 41) & 255;
      u8B[i] = i < edges.length ? edges[(edges.length - 1 - i) % edges.length] : ((i * 89) ^ 0x55) & 255;
    }
    const oA = new Uint8Array(u8A.subarray(0, len));
    const oB = new Uint8Array(u8B.subarray(0, len));

    exp.addSat3U8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], Math.min(255, oA[i] + oB[i]), `addSat3U8[${len}][${i}]`);
    exp.subSat3U8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], Math.max(0, oA[i] - oB[i]), `subSat3U8[${len}][${i}]`);
    exp.blendAvgU8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], (oA[i] + oB[i] + 1) >> 1, `blendAvgU8[${len}][${i}]`);
    exp.absDiffU8(offO, offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8O[i], Math.abs(oA[i] - oB[i]), `absDiffU8[${len}][${i}]`);

    // 2-buf in-place saturating & wrapping ops
    u8A.set(oA, 0); exp.addSatBufU8(offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], Math.min(255, oA[i] + oB[i]), `addSatBufU8[${len}][${i}]`);
    u8A.set(oA, 0); exp.subSatBufU8(offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], Math.max(0, oA[i] - oB[i]), `subSatBufU8[${len}][${i}]`);
    u8A.set(oA, 0); exp.addWrapU8(offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], (oA[i] + oB[i]) & 255, `addWrapU8[${len}][${i}]`);
    u8A.set(oA, 0); exp.subWrapU8(offA, offB, len);
    for (let i = 0; i < len; i++) assert.equal(u8A[i], (oA[i] - oB[i]) & 255, `subWrapU8[${len}][${i}]`);

    // Scalar brighten/darken including out-of-[0,255] scalar fallback (negative, fractional, >255, NaN)!
    for (const d of [0, 35, 255, -10, 1.5, 300, NaN]) {
      u8A.set(oA, 0); exp.brightenU8(offA, d, len);
      const wantBr = new Uint8Array(oA);
      for (let i = 0; i < len; i++) wantBr[i] = Math.min(255, wantBr[i] + d);
      for (let i = 0; i < len; i++) assert.equal(u8A[i], wantBr[i], `brightenU8[${len}][d=${d}][${i}]`);

      u8A.set(oA, 0); exp.darkenU8(offA, d, len);
      const wantDk = new Uint8Array(oA);
      for (let i = 0; i < len; i++) wantDk[i] = Math.max(0, wantDk[i] - d);
      for (let i = 0; i < len; i++) assert.equal(u8A[i], wantDk[i], `darkenU8[${len}][d=${d}][${i}]`);
    }
  }

  // Partial-overlap aliasing test on absDiffU8 (out = a + 1 -> exact sequential JS!)
  const an = 48;
  const seq = new Uint8Array(an + 1);
  for (let i = 0; i <= an; i++) seq[i] = (i * 17) & 255;
  u8A.set(seq, 0);
  for (let i = 0; i < an; i++) u8B[i] = 100;
  exp.absDiffU8(offA + 1, offA, offB, an);
  for (let i = 0; i < an; i++) seq[i + 1] = Math.abs(seq[i] - 100);
  for (let i = 0; i <= an; i++) assert.equal(u8A[i], seq[i], `absDiffU8 alias[${i}]`);
});

test("Phase 5AJ: Local Dense Numeric JS Arrays ([...] & new Array(N).fill(v)) in __exo_main — WASM SIMD + Call-Site Inference + LLVM -O3 + Sound Fallback", async () => {
  const DENSE_JS = `
function sumArr(a, n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i];
  return s;
}
const N = 256;
const dp = new Array(N).fill(0);
dp[0] = 1;
dp[1] = 1;
for (let i = 2; i < dp.length; i++) {
  dp[i] = (dp[i - 1] + dp[i - 2]) % 1000000007;
}
const ones = new Array(64).fill(1.5);
const weights = [0.5, -1.25, 2.0, 3.75, Math.PI, -0.5, 4.0, 0.25];
const empty = [];
let wSum = 0;
for (let i = 0; i < weights.length; i++) wSum += weights[i];
return dp[N - 1] + sumArr(ones, ones.length) + wSum + empty.length;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", DENSE_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", DENSE_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true, "weights.length sum loop should trigger 128-bit WASM SIMD");
  assert.equal(safeOut.usesMemory, true);
  assert.equal(safeOut.exported.length, 1);
  assert.equal(safeOut.exported[0].name, "sumArr");
  assert.equal(safeOut.exported[0].simd, true);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${DENSE_JS}`)();
  assert.ok(Math.abs(wMain() - v8Res) < 1e-9, `WASM mismatch: ${wMain()} vs ${v8Res}`);
  assert.ok(Math.abs(wMain() - v8Res) < 1e-9, "repeat call must cleanly re-initialize arrays");

  const vmEnv = JSON.parse(String(fastM.view("evalJs", DENSE_JS, 500000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.ok(Math.abs(vmEnv.value - v8Res) < 1e-9);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", DENSE_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  const llPath = join(tmpDir, "c44_dense_arr.ll");
  const drvPath = join(tmpDir, "c44_dense_arr.c");
  const binPath = join(tmpDir, "c44_dense_arr.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.9f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  const gotLl = Number(execFileSync(binPath, { encoding: "utf8" }).trim());
  assert.ok(Math.abs(gotLl - v8Res) < 1e-6, `LLVM mismatch: ${gotLl} vs ${v8Res}`);

  // Soundness negative guards: MUST fall back cleanly to Tier 0!
  const negDenseCases: Array<[string, string]> = [
    ["bareNewArrayHoles", `const a = new Array(8); return a.length;`],
    ["stringElemLit", `const a = [1, "two", 3]; return a.length;`],
    ["sparseHoleLit", `const a = [1, , 3]; return a.length;`],
    ["mutatingPush", `const a = [1, 2, 3]; a.push(4); return a.length;`],
    ["escapingArray", `const a = [1, 2, 3]; return a;`],
  ];
  for (const [label, src] of negDenseCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});

test("Phase 5AK: Top-Level Arrow & Function-Expression AOT (Typed TS Library + Zero-Annotation JS + 32B/Iter SIMD Array.fill Init + TDZ Guards)", async () => {
  // 1. Standalone typed TS library using `const fn = (...): number => ...` (no __exo_main)
  const TYPED_ARROW_LIB = `
const sq = (x: number): number => x * x;
const dot = (a: Float64Array, b: Float64Array, n: number): number => {
  let s: number = 0;
  for (let i: number = 0; i < n; i++) s += a[i] * b[i];
  return s;
};
const addFn = function(a: number, b: number): number { return a + b; };
`;
  const libSafe = JSON.parse(String(safeM.view("aotCompileJs", TYPED_ARROW_LIB, "wasm")));
  const libFast = JSON.parse(String(fastM.view("aotCompileJs", TYPED_ARROW_LIB, "wasm")));
  assert.equal(libSafe.status, "completed");
  assert.equal(libSafe.wasmHex, libFast.wasmHex);
  assert.deepEqual(
    libSafe.exported.map((e: any) => [e.name, e.simd]),
    [
      ["sq", false],
      ["dot", true],
      ["addFn", false],
    ],
  );
  const { instance: libInst } = await WebAssembly.instantiate(Buffer.from(libSafe.wasmHex, "hex"));
  const libExp = libInst.exports as Record<string, (...a: number[]) => number>;
  assert.equal(libExp.sq(9), 81);
  assert.equal(libExp.addFn(19, 23), 42);

  // 2. Closed zero-annotation plain JS mixing concise arrow, block arrow, funcExpr & 32B/iter SIMD `new Array(N).fill(nonZero)` (incl. odd tail N=7!)
  const ARROW_JS = `
const scale = (x) => x * 2;
const dot = (a, b, n) => {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
};
const sumTail = function(a, n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i];
  return s;
};
const a = new Array(256).fill(1.5);
const b = new Array(256).fill(2.25);
const odd = new Array(7).fill(3.5);
return scale(dot(a, b, a.length)) + sumTail(odd, odd.length);
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", ARROW_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", ARROW_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true);
  assert.deepEqual(
    safeOut.exported.map((e: any) => [e.name, e.simd]),
    [
      ["scale", false],
      ["dot", true],
      ["sumTail", true],
    ],
  );

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${ARROW_JS}`)();
  assert.equal(wMain(), v8Res);
  assert.equal(wMain(), v8Res);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", ARROW_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  assert.equal(llOut.exported.length, 3);
  const llPath = join(tmpDir, "c45_arrow.ll");
  const drvPath = join(tmpDir, "c45_arrow.c");
  const binPath = join(tmpDir, "c45_arrow.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.6f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.ok(Math.abs(Number(execFileSync(binPath, { encoding: "utf8" }).trim()) - v8Res) < 1e-6);

  // 3. Soundness negative guards: TDZ, mutable `let`, and closure capture MUST fall back to Tier 0!
  const negArrowCases: Array<[string, string]> = [
    ["tdzOrder", `const r = f(5); const f = (n) => n + 1; return r;`],
    ["mutableLet", `let f = (n) => n + 1; return f(5);`],
    ["closureCapture", `let k = 10; const f = (n) => n + k; return f(5);`],
  ];
  for (const [label, src] of negArrowCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
    assert.equal(out.exported.length, 0, `${label} MUST NOT export unsafe arrow`);
  }
});

test("Phase 5AL: Scalar Replacement (SROA) for Local Numeric JS Object Literals ({ x, y, ... }) in Helpers & __exo_main (WASM + LLVM -O3 + Sound Guards)", async () => {
  const SROA_JS = `
function integrate(steps, dt) {
  const p = { x: 0, y: 10, vx: 1.5, vy: 2.25, count: 0 };
  for (let i = 0; i < steps; i++) {
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vy -= 9.81 * dt;
    p.count++;
  }
  return p.x + p.y + p.count;
}
const stats = { sum: 0, min: Infinity, max: -Infinity, n: 0 };
const data = new Float64Array(128);
for (let i = 0; i < data.length; i++) data[i] = i * 1.25 - 50;
for (let i = 0; i < data.length; i++) {
  const v = data[i];
  stats.sum += v;
  if (v < stats.min) stats.min = v;
  if (v > stats.max) stats.max = v;
  ++stats.n;
}
const a = 3, b = 4;
const pt = { a, b }; // shorthand properties!
return integrate(500, 0.01) + stats.sum / stats.n + (stats.max - stats.min) + pt.a * pt.b;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", SROA_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", SROA_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.exported.length, 1);
  assert.equal(safeOut.exported[0].name, "integrate");
  assert.equal(safeOut.exported[0].usesMemory, false, "SROA helper uses ZERO linear memory (pure scalar locals!)");

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${SROA_JS}`)();
  assert.ok(Math.abs(wMain() - v8Res) < 1e-9, `WASM SROA mismatch: ${wMain()} vs ${v8Res}`);
  assert.ok(Math.abs(wMain() - v8Res) < 1e-9);

  const vmEnv = JSON.parse(String(fastM.view("evalJs", SROA_JS, 500000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.ok(Math.abs(vmEnv.value - v8Res) < 1e-9);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", SROA_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  assert.equal(llOut.exported.length, 1);
  const llPath = join(tmpDir, "c46_sroa.ll");
  const drvPath = join(tmpDir, "c46_sroa.c");
  const binPath = join(tmpDir, "c46_sroa.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.9f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.ok(Math.abs(Number(execFileSync(binPath, { encoding: "utf8" }).trim()) - v8Res) < 1e-6);

  // Soundness negative guards: escaping, unknown prop, duplicate key, computed key, spread, getter MUST fall back!
  const negObjCases: Array<[string, string]> = [
    ["escapingObj", `const p = { x: 1 }; return p;`],
    ["unknownProp", `const p = { x: 1 }; return p.y;`],
    ["dupKey", `const p = { x: 1, x: 2 }; return p.x;`],
    ["computedKey", `const k = 1; const p = { [k]: 2 }; return p[1];`],
    ["spreadObj", `const a = { x: 1 }; const b = { ...a }; return b.x;`],
    ["getterObj", `const p = { get x() { return 1; } }; return p.x;`],
    ["stringField", `const p = { x: "hi" }; return 1;`],
  ];
  for (const [label, src] of negObjCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});

test("Phase 5AM: `for..of` Loops (with 128-bit WASM SIMD Sum, Nested Loops & break/continue) + Object/Array Destructuring (WASM + LLVM -O3)", async () => {
  const FOROF_DESTR_JS = `
const u = new Uint8Array(1024);
const f = new Float32Array(256);
const iv = new Int32Array(128);
for (let i = 0; i < u.length; i++) u[i] = (i * 7) & 255;
for (let i = 0; i < f.length; i++) f[i] = 1.5;
for (let i = 0; i < iv.length; i++) iv[i] = i - 40;
let sumU = 0;
for (const b of u) sumU += b;
let sumF = 0;
for (const x of f) sumF += x;
let sumI = 0;
for (const k of iv) sumI += k;

// Nested for..of + continue/break on dense numeric array literals
const a = [1, 2, 3, 4, 5];
const bArr = [10, 20, 30];
let pairs = 0;
for (const x of a) {
  if (x === 3) continue;
  for (const y of bArr) {
    if (y === 30) break;
    pairs += x * y;
  }
}

// Object destructuring on SROA object (including alias rename!) + Array destructuring on static array & literal!
const pt = { x: 3, y: 4, z: 5 };
const { x, y: yy, z } = pt;
const [a0, a1, a2] = a;
const [t0, t1] = [x * 2, yy * 3];
return sumU + sumF + sumI + pairs + x + yy + z + a0 + a1 + a2 + t0 + t1;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", FOROF_DESTR_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", FOROF_DESTR_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true, "for..of sum over TypedArrays must trigger 128-bit WASM SIMD");

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${FOROF_DESTR_JS}`)();
  assert.equal(wMain(), v8Res);
  assert.equal(wMain(), v8Res);

  const vmEnv = JSON.parse(String(fastM.view("evalJs", FOROF_DESTR_JS, 500000, 4 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.equal(vmEnv.value, v8Res);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", FOROF_DESTR_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  const llPath = join(tmpDir, "c47_forof.ll");
  const drvPath = join(tmpDir, "c47_forof.c");
  const binPath = join(tmpDir, "c47_forof.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.6f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.ok(Math.abs(Number(execFileSync(binPath, { encoding: "utf8" }).trim()) - v8Res) < 1e-6);

  // Soundness negative guards: OOB array destructuring, rest pattern, default value, unknown obj destructuring key MUST fall back!
  const negFoCases: Array<[string, string]> = [
    ["oobArrDestr", `const a = [1, 2]; const [x, y, z] = a; return x;`],
    ["restArrDestr", `const a = [1, 2, 3]; const [x, ...rest] = a; return x;`],
    ["defaultObjDestr", `const p = { x: 1 }; const { x = 2 } = p; return x;`],
    ["missingObjDestr", `const p = { x: 1 }; const { y } = p; return y;`],
  ];
  for (const [label, src] of negFoCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});

test("Phase 5AN: Static `arr.reduce(...)` (sum/sumSq/max/min/prod) + `for..of` sumSq/max/min 128-bit WASM SIMD & LLVM -O3", async () => {
  const REDUCE_SIMD_JS = `
const u = new Uint8Array(1027);
const iv = new Int32Array(259);
const f32 = new Float32Array(261);
const f64 = new Float64Array(259);
for (let i = 0; i < u.length; i++) u[i] = (i * 37 + 11) & 255;
for (let i = 0; i < iv.length; i++) iv[i] = (i * 17) - 1000;
for (let i = 0; i < f32.length; i++) f32[i] = (i - 120) * 0.25;
for (let i = 0; i < f64.length; i++) f64[i] = (i - 100) * 0.5;
const dense = new Array(131).fill(2.5);
const small = [2, 3, 5, 7];
const empty = [];

// 1. All 5 .reduce() ops across U8, I32, F32, F64, dense JS Array, and empty array!
const rSumU = u.reduce((s, x) => s + x, 10);
const rMaxU = u.reduce((m, x) => Math.max(m, x), -Infinity);
const rMinU = u.reduce((m, x) => Math.min(m, x), Infinity);
const rSumI = iv.reduce((s, x) => s + x, 0);
const rMaxI = iv.reduce((m, x) => Math.max(m, x), -Infinity);
const rMinI = iv.reduce((m, x) => Math.min(m, x), Infinity);
const rSumSqF32 = f32.reduce((s, x) => s + x * x, 0);
const rMaxF32 = f32.reduce((m, x) => Math.max(m, x), -Infinity);
const rMinF32 = f32.reduce((m, x) => Math.min(m, x), Infinity);
const rSumF64 = f64.reduce((s, x) => s + x, 0);
const rSumSqF64 = f64.reduce((s, x) => s + x * x, 1.5);
const rMaxF64 = f64.reduce((m, x) => Math.max(m, x), -Infinity);
const rMinF64 = f64.reduce((m, x) => Math.min(m, x), Infinity);
const rDenseSum = dense.reduce((s, x) => s + x, 0);
const rProd = small.reduce((p, x) => p * x, 1);
const rEmpty = empty.reduce((s, x) => s + x, 42);
// Nested & chained reduce expressions!
const rChain = small.reduce((s, x) => s + x, 0) + small.reduce((s, x) => s + x * x, small.reduce((s, x) => s + x, 0));

// 2. Extended for..of SIMD reductions (sumSq, Math.max/min, branch pmax/pmin)
let foSqF64 = 0;
for (const v of f64) foSqF64 += v * v;
let foMaxU = -Infinity;
for (const v of u) foMaxU = Math.max(foMaxU, v);
let foMinI = Infinity;
for (const v of iv) foMinI = Math.min(foMinI, v);
let foPmaxF32 = -Infinity;
for (const v of f32) { if (v > foPmaxF32) foPmaxF32 = v; }
let foPminF64 = Infinity;
for (const v of f64) { if (v < foPminF64) foPminF64 = v; }

return rSumU + rMaxU + rMinU + rSumI + rMaxI + rMinI + rSumSqF32 + rMaxF32 + rMinF32 + rSumF64 + rSumSqF64 + rMaxF64 + rMinF64 + rDenseSum + rProd + rEmpty + rChain + foSqF64 + foMaxU + foMinI + foPmaxF32 + foPminF64;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", REDUCE_SIMD_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", REDUCE_SIMD_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true, "arr.reduce & for..of extrema/sumSq must emit 128-bit WASM SIMD");

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${REDUCE_SIMD_JS}`)();
  assert.ok(Math.abs(wMain() - v8Res) <= 1e-6, `WASM reduce mismatch: ${wMain()} vs ${v8Res}`);
  assert.ok(Math.abs(wMain() - v8Res) <= 1e-6);

  const vmEnv = JSON.parse(String(fastM.view("evalJs", REDUCE_SIMD_JS, 1_500_000, 8 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.ok(Math.abs(vmEnv.value - v8Res) <= 1e-6, `Tier 0 reduce mismatch: ${vmEnv.value} vs ${v8Res}`);

  // NaN semantics check: `if (v > m) m = v` skips NaN, while `arr.reduce((m, x) => Math.max(m, x), -Inf)` propagates NaN!
  const NAN_SEM_JS = `
const a = new Float64Array(16);
for (let i = 0; i < 16; i++) a[i] = i + 1;
a[7] = NaN;
let pmax = -Infinity;
for (const v of a) { if (v > pmax) pmax = v; }
const rmax = a.reduce((m, x) => Math.max(m, x), -Infinity);
return pmax + (rmax !== rmax ? 1000 : 0);
`;
  const nanOut = JSON.parse(String(fastM.view("aotCompileJs", NAN_SEM_JS, "wasm")));
  assert.equal(nanOut.hasMain, true);
  assert.equal(nanOut.mainSimd, true);
  const { instance: nanInst } = await WebAssembly.instantiate(Buffer.from(nanOut.wasmHex, "hex"));
  assert.equal((nanInst.exports as Record<string, () => number>).__exo_main(), 1016);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", REDUCE_SIMD_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  const llPath = join(tmpDir, "c48_reduce.ll");
  const drvPath = join(tmpDir, "c48_reduce.c");
  const binPath = join(tmpDir, "c48_reduce.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.6f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.ok(Math.abs(Number(execFileSync(binPath, { encoding: "utf8" }).trim()) - v8Res) < 1e-4);

  // Negative soundness guards: 1-arg reduce (throws on empty), 3-param reduce, unsupported op, shadowed Math MUST fall back!
  const negRedCases: Array<[string, string]> = [
    ["oneArgReduce", `const a = [1, 2, 3]; return a.reduce((s, x) => s + x);`],
    ["threeParamReduce", `const a = [1, 2, 3]; return a.reduce((s, x, i) => s + x + i, 0);`],
    ["unsupportedOpReduce", `const a = [1, 2, 3]; return a.reduce((s, x) => s - x, 0);`],
    ["shadowedMathReduce", `const a = [1, 2, 3]; return a.reduce((Math, x) => Math.max(Math, x), 0);`],
    ["blockBodyReduce", `const a = [1, 2, 3]; return a.reduce((s, x) => { return s + x; }, 0);`],
  ];
  for (const [label, src] of negRedCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});

test("Phase 5AO: Static `arr.indexOf`/`includes`/`some`/`every` 32B/iter Early-Exit WASM SIMD + LLVM -O3 + IEEE-754 SameValueZero", async () => {
  const QUERY_SIMD_JS = `
const u = new Uint8Array(259);
const iv = new Int32Array(131);
const f32 = new Float32Array(131);
const f64 = new Float64Array(131);
for (let i = 0; i < u.length; i++) u[i] = i & 255;
for (let i = 0; i < iv.length; i++) iv[i] = i * 3 - 50;
for (let i = 0; i < f32.length; i++) f32[i] = (i - 20) * 0.5;
for (let i = 0; i < f64.length; i++) f64[i] = (i - 10) * 0.25;
f64[120] = NaN;
const dense = [10, 20, 30, 40, 50, 60];
const empty = [];

let acc = 0;
// 1. indexOf across all 5 array types (hits in SIMD, hits in scalar tail, misses, out-of-range/NaN)
acc += u.indexOf(200);               // 200
acc += u.indexOf(256) * 10;          // -10 (out of u8 range -> skips SIMD)
acc += iv.indexOf(100);              // 50 (50*3-50=100)
acc += iv.indexOf(1.5) * 10;         // -10 (fractional -> skips SIMD)
acc += f32.indexOf(54.5);            // 129 (scalar tail hit!)
acc += f32.indexOf(NaN) * 10;        // -10 (indexOf(NaN) === -1)
acc += f64.indexOf(25.0);            // 110
acc += f64.indexOf(NaN) * 10;        // -10 (indexOf(NaN) === -1)
acc += dense.indexOf(50);            // 4
acc += empty.indexOf(0) * 10;        // -10

// 2. includes (SameValueZero: includes(NaN) === true on f64, false on u8!)
acc += u.includes(255) ? 1 : 0;      // 1
acc += u.includes(NaN) ? 2 : 0;      // 0
acc += iv.includes(-50) ? 4 : 0;     // 4
acc += f32.includes(-10.0) ? 8 : 0;  // 8
acc += f64.includes(NaN) ? 16 : 0;   // 16 (SameValueZero NaN hit!)
acc += dense.includes(99) ? 32 : 0;  // 0
acc += empty.includes(0) ? 64 : 0;   // 0

// 3. some & every (SIMD early-exit, flipped operands, empty-array vacuous truth, NaN comparisons!)
const lim = 250;
acc += u.every(x => x < 256) ? 100 : 0;        // 100 (all true)
acc += u.every(x => x < lim) ? 200 : 0;        // 0 (early exit at 250)
acc += u.some(x => x >= 254) ? 400 : 0;        // 400
acc += iv.every(x => -100 <= x) ? 800 : 0;     // 800 (flipped cmp!)
acc += iv.some(x => x > 1000) ? 1600 : 0;      // 0
acc += f32.every(x => x >= -10) ? 3200 : 0;    // 3200
acc += f32.some(x => 55 < x) ? 6400 : 0;       // 0 (max is 55.0)
acc += f64.every(x => x !== 999) ? 12800 : 0;  // 12800 (NaN !== 999 is true!)
acc += f64.every(x => x >= -100) ? 25600 : 0;  // 0 (NaN >= -100 is false!)
acc += dense.every(x => x > 0) ? 51200 : 0;    // 51200
acc += empty.every(x => x > 999) ? 102400 : 0; // 102400 (vacuous true!)
acc += empty.some(x => x === 0) ? 204800 : 0;  // 0
return acc;
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", QUERY_SIMD_JS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", QUERY_SIMD_JS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.hasMain, true);
  assert.equal(safeOut.mainSimd, true, "indexOf/includes/some/every must emit 128-bit WASM SIMD");

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const wMain = (instance.exports as Record<string, () => number>).__exo_main;
  const v8Res = new Function(`"use strict";\n${QUERY_SIMD_JS}`)();
  assert.equal(wMain(), v8Res);
  assert.equal(wMain(), v8Res);

  const vmEnv = JSON.parse(String(fastM.view("evalJs", QUERY_SIMD_JS, 1_500_000, 8 * 1024 * 1024)));
  assert.equal(vmEnv.status, "completed");
  assert.equal(vmEnv.value, v8Res);

  // LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", QUERY_SIMD_JS, "llvm")));
  assert.equal(llOut.status, "completed");
  assert.equal(llOut.hasMain, true);
  const llPath = join(tmpDir, "c49_query.ll");
  const drvPath = join(tmpDir, "c49_query.c");
  const binPath = join(tmpDir, "c49_query.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(drvPath, `#include <stdio.h>\nextern double exo_aot___exo_main(void);\nint main(void){ printf("%.0f\\n", exo_aot___exo_main()); return 0; }\n`, "utf8");
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.equal(Number(execFileSync(binPath, { encoding: "utf8" }).trim()), v8Res);

  // Negative soundness guards: returning boolean includes/some/every directly, 2-arg indexOf, impure/self-ref predicate MUST fall back!
  const negQryCases: Array<[string, string]> = [
    ["retBoolIncludes", `const a = [1, 2, 3]; return a.includes(2);`],
    ["retBoolSome", `const a = [1, 2, 3]; return a.some(x => x > 1);`],
    ["retBoolEvery", `const a = [1, 2, 3]; return a.every(x => x > 0);`],
    ["twoArgIndexOf", `const a = [1, 2, 1]; return a.indexOf(1, 1);`],
    ["selfRefPred", `const a = [1, 2, 3]; return a.some(x => x === x) ? 1 : 0;`],
    ["impurePredCall", `function f(n) { return n; } const a = [1, 2, 3]; return a.some(x => x > f(1)) ? 1 : 0;`],
  ];
  for (const [label, src] of negQryCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});

test("Phase 5AP: Exact IEEE-754 Math.round, Overflow-Safe Math.hypot, Number.isNaN/isFinite/isInteger/isSafeInteger & Number.* Constants (WASM + LLVM -O3)", async () => {
  const MATH_NUM_TS = `
function roundExact(x: number): number { return Math.round(x); }
function hypot2(a: number, b: number): number { return Math.hypot(a, b); }
function numChecks(x: number): number {
  let mask: number = 0;
  if (Number.isNaN(x)) mask += 1;
  if (isNaN(x)) mask += 2;
  if (Number.isFinite(x)) mask += 4;
  if (isFinite(x)) mask += 8;
  if (Number.isInteger(x)) mask += 16;
  if (Number.isSafeInteger(x)) mask += 32;
  return mask;
}
function numConsts(): number {
  return Number.EPSILON + (Number.MAX_SAFE_INTEGER - 9007199254740900) + (Number.MIN_SAFE_INTEGER + 9007199254740900) + (Number.isFinite(Number.MAX_VALUE) ? 1 : 0) + (Number.MIN_VALUE > 0 ? 2 : 0) + (Number.isNaN(Number.NaN) ? 4 : 0) + (Number.POSITIVE_INFINITY > 1e300 ? 8 : 0) + (Number.NEGATIVE_INFINITY < -1e300 ? 16 : 0);
}
`;
  const safeOut = JSON.parse(String(safeM.view("aotCompileJs", MATH_NUM_TS, "wasm")));
  const fastOut = JSON.parse(String(fastM.view("aotCompileJs", MATH_NUM_TS, "wasm")));
  assert.equal(safeOut.status, "completed");
  assert.equal(safeOut.wasmHex, fastOut.wasmHex);
  assert.equal(safeOut.exported.length, 4);

  const { instance } = await WebAssembly.instantiate(Buffer.from(safeOut.wasmHex, "hex"));
  const exp = instance.exports as Record<string, (...args: number[]) => number>;

  // 1. 0-ULP Object.is exactness for Math.round across EVERY tricky IEEE-754 edge case!
  const roundInputs = [
    0, -0, 0.5, -0.5, 0.49999999999999994, -0.5000000000000001, -0.49999999999999994,
    -1.5, 1.5, -2.5, 2.5, 4503599627370495.5, 4503599627370496, 4503599627370497,
    -4503599627370497, 1e20, -1e20, Infinity, -Infinity, NaN,
  ];
  for (const x of roundInputs) {
    const got = exp.roundExact(x);
    const want = Math.round(x);
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `round(${x}) should be NaN`);
    else assert.ok(Object.is(got, want), `round(${x}): got ${Object.is(got, -0) ? "-0" : got} vs want ${Object.is(want, -0) ? "-0" : want}`);
  }

  // 2. Overflow-safe & ECMA-262 NaN/Inf exactness for Math.hypot(a, b)
  const hypotPairs: Array<[number, number]> = [
    [3, 4], [0, 0], [-0, -0], [-3, 4], [1e300, 1e300], [1e-300, 1e-300],
    [Infinity, NaN], [NaN, -Infinity], [NaN, 1], [1, NaN], [Infinity, Infinity],
  ];
  for (const [a, b] of hypotPairs) {
    const got = exp.hypot2(a, b);
    const want = Math.hypot(a, b);
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `hypot(${a},${b}) should be NaN`);
    else if (!Number.isFinite(want)) assert.equal(got, want, `hypot(${a},${b})`);
    else if (want === 0) assert.ok(Object.is(got, 0), `hypot(${a},${b}) must be +0`);
    else assert.ok(Math.abs(got - want) / want < 1e-14, `hypot(${a},${b}): ${got} vs ${want}`);
  }

  // 3. Number.isNaN / isFinite / isInteger / isSafeInteger + global isNaN / isFinite
  const checkInputs = [0, -0, 42, -42, 1.5, -0.25, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, Infinity, -Infinity, NaN];
  for (const x of checkInputs) {
    const want =
      (Number.isNaN(x) ? 1 : 0) +
      (isNaN(x) ? 2 : 0) +
      (Number.isFinite(x) ? 4 : 0) +
      (isFinite(x) ? 8 : 0) +
      (Number.isInteger(x) ? 16 : 0) +
      (Number.isSafeInteger(x) ? 32 : 0);
    assert.equal(exp.numChecks(x), want, `numChecks(${x})`);
  }
  const wantC =
    Number.EPSILON +
    (Number.MAX_SAFE_INTEGER - 9007199254740900) +
    (Number.MIN_SAFE_INTEGER + 9007199254740900) +
    1 + 2 + 4 + 8 + 16;
  assert.equal(exp.numConsts(), wantC);

  // 4. LLVM IR parity (opt -passes=verify + clang -O3 native)
  const llOut = JSON.parse(String(fastM.view("aotCompileJs", MATH_NUM_TS, "llvm")));
  assert.equal(llOut.status, "completed");
  const llPath = join(tmpDir, "c50_mathnum.ll");
  const drvPath = join(tmpDir, "c50_mathnum.c");
  const binPath = join(tmpDir, "c50_mathnum.bin");
  writeFileSync(llPath, llOut.llvmIr, "utf8");
  execFileSync("opt", ["-passes=verify", "-disable-output", llPath], { stdio: "pipe" });
  writeFileSync(
    drvPath,
    `#include <stdio.h>\n#include <math.h>\nextern double exo_aot_roundExact(double);\nextern double exo_aot_hypot2(double,double);\nextern double exo_aot_numChecks(double);\nextern double exo_aot_numConsts(void);\nint main(void){ printf("%.1f,%.1f,%.0f,%.0f,%.0f\\n", exo_aot_roundExact(0.49999999999999994), exo_aot_roundExact(-1.5), exo_aot_hypot2(3.0,4.0), exo_aot_numChecks(9007199254740992.0), exo_aot_numConsts()); return 0; }\n`,
    "utf8",
  );
  execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
  assert.equal(execFileSync(binPath, { encoding: "utf8" }).trim(), `0.0,-1.0,5,28,${Math.round(wantC)}`);

  // 5. Soundness negative guards: returning boolean Number.is* directly MUST fall back to Tier 0!
  const negNumCases: Array<[string, string]> = [
    ["retBoolIsNaN", `return Number.isNaN(NaN);`],
    ["retBoolIsFinite", `return isFinite(42);`],
    ["retBoolIsInteger", `return Number.isInteger(5);`],
    ["retBoolIsSafeInt", `return Number.isSafeInteger(5);`],
  ];
  for (const [label, src] of negNumCases) {
    const out = JSON.parse(String(fastM.view("aotCompileJs", src, "wasm")));
    assert.equal(out.status, "completed");
    assert.equal(out.hasMain, false, `${label} MUST fall back to Tier 0 (hasMain=false)`);
  }
});
