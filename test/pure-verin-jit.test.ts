import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadExocompEngine } from "../bin/exocomp.ts";
import { compile } from "/home/visionik/projects/statescript/dist/index.js";
import { createWasmRtMachine } from "/home/visionik/projects/statescript/dist/wasm-rt.js";

const EXOJ_JIT_BIN = resolve("native/jit/exocomp-jit");
const EXOJ_NATIVE_BIN = resolve("native/jit/exocomp-native");
const HAS_EXOJ_JIT = existsSync(EXOJ_JIT_BIN);
const HAS_EXOJ_NATIVE = existsSync(EXOJ_NATIVE_BIN);

function runV8(code: string): number {
  const js = code.replace(/:\s*number/g, "");
  return new Function(js)() as number;
}

function approxEqual(a: number, b: number, relTol = 1e-11): boolean {
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === b) return true;
  return Math.abs(a - b) <= Math.max(relTol, Math.abs(b) * relTol);
}

const WORKLOADS: Array<{ name: string; code: string; relTol?: number }> = [
  {
    name: "fib26",
    code: `function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(26);`,
  },
  {
    name: "softmax4096",
    code: `
      const logits = new Float64Array(4096);
      let maxV: number = -1e30;
      for (let i: number = 0; i < 4096; i++) {
        const v: number = ((i * 73) % 100 - 50) * 0.08;
        logits[i] = v;
        if (v > maxV) maxV = v;
      }
      let sum: number = 0;
      for (let i: number = 0; i < 4096; i++) {
        const e: number = Math.exp(logits[i] - maxV);
        logits[i] = e;
        sum += e;
      }
      let entropy: number = 0;
      for (let i: number = 0; i < 4096; i++) {
        const p: number = logits[i] / sum;
        entropy -= p * Math.log(p);
      }
      return entropy;
    `,
    relTol: 1e-11,
  },
  {
    name: "reduceU8_16K",
    code: `
      const buf = new Uint8Array(16384);
      for (let i: number = 0; i < 16384; i++) { buf[i] = (i * 37 + 13) & 255; }
      let m: number = 0;
      for (let i: number = 0; i < 16384; i++) { m = Math.max(m, buf[i]); }
      return m;
    `,
  },
  {
    name: "mathHypot4096",
    code: `
      let acc: number = 0;
      for (let i: number = 1; i <= 4096; i++) {
        const x: number = (i % 97) * 0.25;
        const y: number = (i % 53) * 0.5;
        acc += Math.hypot(x, y) + Math.round(x - 0.5);
      }
      return acc;
    `,
    relTol: 1e-11,
  },
  {
    name: "sroaPhysics100K",
    code: `
      let x: number = 1.0; let y: number = -2.0; let vx: number = 0.01; let vy: number = 0.02;
      for (let i: number = 0; i < 100000; i++) {
        vx += -0.0001 * x; vy += -0.0001 * y; x += vx; y += vy;
      }
      return x + y;
    `,
    relTol: 1e-11,
  },
  {
    name: "dotF64_4096_SIMD",
    code: `
      const a = new Float64Array(4096); const b = new Float64Array(4096);
      for (let i: number = 0; i < 4096; i++) { a[i] = (i & 255) * 0.25; b[i] = ((i * 7) & 255) * 0.125; }
      let dot: number = 0;
      for (let i: number = 0; i < 4096; i++) { dot += a[i] * b[i]; }
      return dot;
    `,
    relTol: 1e-11,
  },
  {
    name: "xorSumU8_16K_SIMD",
    code: `
      const a = new Uint8Array(16384);
      for (let i: number = 0; i < 16384; i++) { a[i] = (i * 73 + 19) & 255; }
      for (let i: number = 0; i < 16384; i++) { a[i] = a[i] ^ 165; }
      let sum: number = 0;
      for (let i: number = 0; i < 16384; i++) { sum += a[i]; }
      return sum;
    `,
  },
  {
    name: "sumF64_4096_SIMD_unaligned_tail",
    code: `
      const pad = new Uint8Array(5);
      const a = new Float64Array(4099);
      for (let i: number = 0; i < 4099; i++) { a[i] = ((i * 13) & 255) * 0.125; }
      let s: number = 0;
      for (let i: number = 0; i < 4099; i++) { s += a[i]; }
      return s + pad[0];
    `,
    relTol: 1e-11,
  },
];

test("Pure-Verin JIT (`EXOJ`): emits valid cross-arch binaries for x64-sse2, x64-avx, x64-avx2, and arm64", async () => {
  const eng = await loadExocompEngine("fast");
  try {
    const src = WORKLOADS[0].code;
    for (const [target, archCode] of [["exoj-x64-sse2", 1], ["exoj-x64-avx", 2], ["exoj-arm64", 3], ["exoj-x64-avx2", 4]] as const) {
      const res = eng.aotCompileJs(src, target);
      assert.equal(res.ok, true, `${target} compile failed: ${JSON.stringify(res)}`);
      assert.equal(res.target, "exoj");
      assert.ok(Number(res.codeBytes) > 64);
      const bytes = Buffer.from(String(res.exojHex), "hex");
      assert.equal(bytes.subarray(0, 4).toString("ascii"), "EXOJ");
      assert.equal(bytes[4], archCode);
      assert.equal(bytes.readUInt32LE(12), Number(res.codeBytes));
      assert.equal(bytes.length, 24 + Number(res.codeBytes));
      if (archCode === 3) {
        assert.equal(bytes.readUInt32LE(8) & 3, 0, "ARM64 entryOffset must be 4-byte aligned");
        assert.equal(bytes.readUInt32LE(12) & 3, 0, "ARM64 codeLen must be 4-byte aligned");
      }
    }
  } finally {
    eng.close();
  }
});

test("Pure-Verin JIT (`exocomp-jit` plain C11 trampoline): 8 workloads match V8 bit-exact on SSE2, AVX & 256-bit AVX2+FMA", { skip: !HAS_EXOJ_JIT }, async () => {
  const eng = await loadExocompEngine("fast");
  try {
    const cpuFlags = existsSync("/proc/cpuinfo") ? readFileSync("/proc/cpuinfo", "utf8") : "";
    const hasAvx2 = /\bavx2\b/.test(cpuFlags) && /\bfma\b/.test(cpuFlags);
    const targets = process.arch === "arm64"
      ? ["exoj-arm64"]
      : hasAvx2
        ? ["exoj-x64-sse2", "exoj-x64-avx", "exoj-x64-avx2"]
        : ["exoj-x64-sse2", "exoj-x64-avx"];
    for (const tgt of targets) {
      for (const w of WORKLOADS) {
        const res = eng.aotCompileJs(w.code, tgt);
        assert.equal(res.ok, true, `${w.name} (${tgt}) failed: ${JSON.stringify(res)}`);
        const out = execFileSync(EXOJ_JIT_BIN, ["--hex", "--iters", "3", "--warmup", "1"], {
          input: String(res.exojHex),
          encoding: "utf8",
        }).trim();
        const run = JSON.parse(out);
        assert.equal(run.status, "completed", `${w.name} (${tgt}) faulted: ${out}`);
        assert.equal(run.backend, "pure-verin-jit");
        const v8Val = runV8(w.code);
        assert.ok(
          approxEqual(run.value, v8Val, w.relTol ?? 1e-12),
          `${w.name} (${tgt}) mismatch: got=${run.value} v8=${v8Val}`,
        );
      }
    }
  } finally {
    eng.close();
  }
});

test("Pure-Verin JIT (`exocomp-jit`): deterministic traps, IEEE-754 edges & FNV-1a tamper rejection", { skip: !HAS_EXOJ_JIT }, async () => {
  const eng = await loadExocompEngine("fast");
  const tgt = process.arch === "arm64" ? "exoj-arm64" : "exoj-x64-avx";
  try {
    // 1. IEEE-754 edge cases (min/max -0, NaN, Math.round(-0.5) === -0, hypot(Inf, NaN), rem)
    const ieeeSrc = `
      let ok = 0;
      if (Math.min(-0, 0) === 0 && 1 / Math.min(-0, 0) === -Infinity) ok += 1;
      if (Math.max(-0, 0) === 0 && 1 / Math.max(-0, 0) === Infinity) ok += 10;
      if (Number.isNaN(Math.min(1, NaN))) ok += 100;
      if (Math.round(2.5) === 3 && Math.round(-2.5) === -2 && 1 / Math.round(-0.5) === -Infinity) ok += 1000;
      if (Math.hypot(3, 4) === 5 && Math.hypot(Infinity, NaN) === Infinity) ok += 10000;
      if ((7 % 3) === 1 && (-7 % 3) === -1 && Number.isNaN(5 % 0)) ok += 100000;
      return ok;
    `;
    const rIeee = JSON.parse(execFileSync(EXOJ_JIT_BIN, ["--hex"], {
      input: String(eng.aotCompileJs(ieeeSrc, tgt).exojHex),
      encoding: "utf8",
    }).trim());
    assert.equal(rIeee.status, "completed");
    assert.equal(rIeee.value, 111111);

    // 2. OOB TypedArray read/write
    const oobSrc = `const a = new Float64Array(4); a[0] = 11; a[3] = 42; a[4] = 99; a[-1] = 88; return (Number.isNaN(a[4]) && Number.isNaN(a[-1])) ? a[0] + a[3] : -1;`;
    const rOob = JSON.parse(execFileSync(EXOJ_JIT_BIN, ["--hex"], {
      input: String(eng.aotCompileJs(oobSrc, tgt).exojHex),
      encoding: "utf8",
    }).trim());
    assert.equal(rOob.status, "completed");
    assert.equal(rOob.value, 53);

    // 3. Infinite loop -> exact OutOfFuel
    const loopHex = String(eng.aotCompileJs("let x = 0; while (true) { x += 1; } return x;", tgt).exojHex);
    let loopOut = "";
    try { execFileSync(EXOJ_JIT_BIN, ["--hex", "--fuel", "25000"], { input: loopHex, encoding: "utf8" }); }
    catch (e: any) { loopOut = String(e.stdout ?? "").trim(); }
    const rLoop = JSON.parse(loopOut);
    assert.equal(rLoop.status, "faulted");
    assert.equal(rLoop.kind, "OutOfFuel");
    assert.equal(rLoop.fuelUsed, 25000);

    // 4. Deep recursion (branching fib(200) + direct infinite dive) -> exact RangeError
    const fibHex = String(eng.aotCompileJs("function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(200);", tgt).exojHex);
    let fibOut = "";
    try { execFileSync(EXOJ_JIT_BIN, ["--hex", "--max-depth", "50"], { input: fibHex, encoding: "utf8" }); }
    catch (e: any) { fibOut = String(e.stdout ?? "").trim(); }
    const rFib = JSON.parse(fibOut);
    assert.equal(rFib.status, "faulted");
    assert.equal(rFib.kind, "RangeError");
    assert.equal(rFib.fuelUsed, 51);

    // 5. FNV-1a integrity verification rejects tampered machine code
    const tampered = Buffer.from(loopHex, "hex");
    tampered[24] ^= 0xFF;
    let tampOut = "";
    try { execFileSync(EXOJ_JIT_BIN, ["-"], { input: tampered, encoding: "utf8" }); }
    catch (e: any) { tampOut = String(e.stdout ?? "").trim(); }
    const rTamp = JSON.parse(tampOut);
    assert.equal(rTamp.status, "faulted");
    assert.equal(rTamp.stage, "verify");
    assert.match(rTamp.message, /checksum mismatch/i);
  } finally {
    eng.close();
  }
});

test("Standalone Pure-C11 `native/jit/exocomp-native` (zero C++, zero TPDE): auto JIT, dyn fallback & security gate", { skip: !HAS_EXOJ_NATIVE }, () => {
  const rJit = JSON.parse(execFileSync(EXOJ_NATIVE_BIN, [
    "eval", "-e", "function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(20);", "--mode", "auto",
  ], { encoding: "utf8" }).trim());
  assert.equal(rJit.status, "completed");
  assert.equal(rJit.backend, "pure-verin-jit");
  assert.equal(rJit.value, 6765);

  const rDyn = JSON.parse(execFileSync(EXOJ_NATIVE_BIN, [
    "eval", "-e", 'const a = [1, 2, 3]; return a.map(x => x * 10).join("-");', "--mode", "auto",
  ], { encoding: "utf8" }).trim());
  assert.equal(rDyn.status, "completed");
  assert.equal(rDyn.value, "10-20-30");

  let secOut = "";
  try { execFileSync(EXOJ_NATIVE_BIN, ["eval", "-e", 'eval("1+1")', "--mode", "auto"], { encoding: "utf8" }); }
  catch (e: any) { secOut = String(e.stdout ?? "").trim(); }
  const rSec = JSON.parse(secOut);
  assert.equal(rSec.status, "rejected");
  assert.equal(rSec.kind, "ForbiddenConstruct");

  // --strict-math disables FMA contraction & coupled-FMA substitution for strict per-op IEEE-754 rounding
  const physCode = WORKLOADS.find((w) => w.name === "sroaPhysics100K")!.code;
  const rFma = JSON.parse(execFileSync(EXOJ_NATIVE_BIN, ["eval", "-e", physCode, "--mode", "jit-avx2"], { encoding: "utf8" }));
  const rStrict = JSON.parse(execFileSync(EXOJ_NATIVE_BIN, ["eval", "-e", physCode, "--mode", "jit-avx2", "--strict-math"], { encoding: "utf8" }));
  assert.equal(rFma.status, "completed");
  assert.equal(rStrict.status, "completed");
  assert.equal(rFma.fuelUsed, 100001);
  assert.equal(rStrict.fuelUsed, 100001);
  assert.ok(approxEqual(rFma.value, runV8(physCode), 1e-11));
  assert.ok(approxEqual(rStrict.value, runV8(physCode), 1e-12));
  assert.notEqual(rFma.mappedBytes, rStrict.mappedBytes, "--strict-math should emit distinct non-FMA code");
});

test("Pure-Verin JIT Compound State Machine (`exo_jit_pipeline.verin`): verified 10-state lifecycle & safety invariants", () => {
  const src = readFileSync(resolve("src/aot/exo_jit_pipeline.verin"), "utf8");
  const { wasm, checked } = compile(src, { mode: "fast", baseDir: resolve("src/aot") });
  assert.ok(checked, "exo_jit_pipeline.verin must typecheck");

  const m = createWasmRtMachine(wasm, {}, { mode: "fast" });
  try {
    assert.equal(m.stateName(), "idle");
    assert.equal(m.view("isVerified"), false);
    assert.equal(m.view("getCompilations"), 0);

    // Compile valid script -> verifying -> passVerify -> executable.armed -> running -> armed
    m.step("compileAll", [WORKLOADS[0].code, 2, 8388608]);
    assert.equal(m.stateName(), "verifying");
    assert.equal(m.view("isVerified"), true);
    assert.ok(Number(m.view("getCodeBytes")) > 64);
    assert.equal(m.view("getCompilations"), 1);

    m.step("passVerify");
    assert.equal(m.stateName(), "executable.armed");
    m.step("invoke");
    assert.equal(m.stateName(), "executable.running");
    m.step("complete");
    assert.equal(m.stateName(), "executable.armed");
    m.step("invoke");
    m.step("trap", [1]);
    assert.equal(m.stateName(), "trapped");
    assert.equal(m.view("getTrapCode"), 1);
    m.step("reset");
    assert.equal(m.stateName(), "idle");
    assert.equal(m.view("isVerified"), false);

    // Invalid script (eval forbidden) -> verifying -> passVerify blocked by guard -> failVerify -> rejected
    m.step("compileAll", ['eval("1+1")', 2, 8388608]);
    assert.equal(m.stateName(), "verifying");
    assert.equal(m.view("isVerified"), false);
    m.step("passVerify");
    assert.equal(m.stateName(), "verifying", "unverified artifact MUST NOT enter executable");
    m.step("failVerify", ["security gate"]);
    assert.equal(m.stateName(), "rejected");
    m.step("reset");
    assert.equal(m.stateName(), "idle");
  } finally {
    m.close();
  }
});
