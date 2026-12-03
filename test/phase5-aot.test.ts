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
  const o = { v: n };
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
    assert.equal(aotVal, vmEnv.value, `WASM AOT != Tier 0 VM for ${fnName}(${args})`);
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
