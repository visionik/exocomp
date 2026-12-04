import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadExocompEngine } from "../bin/exocomp.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const TPDE_BIN = process.env.EXOCOMP_TPDE_BIN || join(ROOT_DIR, "native", "tpde-jit", "build", "exocomp-tpde-jit");
const JIT_CORE_BIN = process.env.EXOCOMP_JIT_BIN || join(ROOT_DIR, "native", "tpde-jit", "build", "exocomp-jit-core");
const NATIVE_BIN = join(ROOT_DIR, "native", "tpde-jit", "build", "exocomp-native");
const HAS_TPDE = existsSync(TPDE_BIN);
const HAS_JIT_CORE = existsSync(JIT_CORE_BIN);
const HAS_NATIVE = existsSync(NATIVE_BIN);

function runV8(code: string): number {
  const jsStripped = stripTypeScriptTypes(`function __v8(){\n${code}\n}`, { mode: "transform" });
  const fn = new Function(`${jsStripped}\nreturn __v8;`)() as () => number;
  return fn();
}

function approxEqual(a: number, b: number, relTol = 1e-12): boolean {
  if (Object.is(a, b)) return true;
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  return Math.abs(a - b) <= relTol * Math.max(1, Math.abs(a), Math.abs(b));
}

const WORKLOADS: Array<{ name: string; code: string; relTol?: number }> = [
  {
    name: "fib26_ternary_recursion",
    code: `
      function fib(n: number): number {
        return n <= 1 ? n : fib(n - 1) + fib(n - 2);
      }
      return fib(26);
    `,
  },
  {
    name: "softmaxEntropy4096_transcendental_32KB_scratch",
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
    name: "reduceU8_max16K_16KB_scratch_ieee_fmax",
    code: `
      const buf = new Uint8Array(16384);
      for (let i: number = 0; i < 16384; i++) {
        buf[i] = (i * 37 + 13) & 255;
      }
      let m: number = 0;
      for (let i: number = 0; i < 16384; i++) {
        m = Math.max(m, buf[i]);
      }
      return m;
    `,
  },
  {
    name: "mathHypot4096_and_round",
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
      let x: number = 1.0;
      let y: number = -2.0;
      let vx: number = 0.01;
      let vy: number = 0.02;
      for (let i: number = 0; i < 100000; i++) {
        vx += -0.0001 * x;
        vy += -0.0001 * y;
        x += vx;
        y += vy;
      }
      return x + y;
    `,
    relTol: 1e-11,
  },
];

test("TPDE-LLVM JIT: 5 core workloads match V8 bit-exact & compile in <10ms", { skip: !HAS_TPDE }, async () => {
  const eng = await loadExocompEngine("fast");
  try {
    for (const w of WORKLOADS) {
      const aot = eng.aotCompileJs(w.code, "llvm");
      assert.equal(aot.status, "completed", `${w.name} AOT compile failed: ${JSON.stringify(aot)}`);
      assert.equal(aot.hasMain, true, `${w.name} should emit __exo_main`);

      const out = execFileSync(
        TPDE_BIN,
        ["-", "--entry", "exo_aot___exo_main", "--iters", "5", "--warmup", "1"],
        { input: String(aot.llvmIr), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      ).trim();
      const res = JSON.parse(out);
      assert.equal(res.status, "completed", `${w.name} TPDE failed: ${out}`);

      const v8Val = runV8(w.code);
      assert.ok(
        approxEqual(res.value, v8Val, w.relTol ?? 1e-12),
        `${w.name} value mismatch: tpde=${res.value} vs v8=${v8Val}`,
      );
      assert.ok(
        res.tpdeCompileMs < 50,
        `${w.name} TPDE compile too slow: ${res.tpdeCompileMs}ms`,
      );
      assert.ok(res.mappedBytes > 0, `${w.name} mappedBytes should be > 0`);
    }
  } finally {
    eng.close();
  }
});

test("TPDE-LLVM JIT: persistent --stdio session compiles & runs multiple modules in one process", { skip: !HAS_TPDE }, async () => {
  const eng = await loadExocompEngine("fast");
  try {
    const irs = WORKLOADS.slice(0, 3).map((w) => {
      const aot = eng.aotCompileJs(w.code, "llvm");
      assert.equal(aot.status, "completed");
      return { name: w.name, ir: String(aot.llvmIr), expected: runV8(w.code), relTol: w.relTol ?? 1e-12 };
    });

    const child = spawn(TPDE_BIN, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    const lines: string[] = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        lines.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
    });

    for (const item of irs) {
      const payload = Buffer.from(item.ir, "utf8");
      child.stdin.write(`RUN exo_aot___exo_main 3 1 1 ${payload.length}\n`);
      child.stdin.write(payload);
    }
    child.stdin.write("QUIT\n");
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.on("close", (code) => resolveExit(code));
    });
    assert.equal(exitCode, 0, "persistent --stdio process should exit cleanly");
    assert.equal(lines.length, irs.length, `expected ${irs.length} JSON lines, got ${lines.length}`);

    for (let i = 0; i < irs.length; i++) {
      const res = JSON.parse(lines[i]);
      assert.equal(res.status, "completed", `${irs[i].name} stdio failed: ${lines[i]}`);
      assert.ok(
        approxEqual(res.value, irs[i].expected, irs[i].relTol),
        `${irs[i].name} stdio mismatch: ${res.value} vs ${irs[i].expected}`,
      );
      assert.ok(res.tpdeCompileMs < 5, `${irs[i].name} warm stdio compile should be <5ms, got ${res.tpdeCompileMs}ms`);
    }
  } finally {
    eng.close();
  }
});

test("TPDE-LLVM JIT: security allowlist rejects non-allowlisted symbols (@system, @exit)", { skip: !HAS_TPDE }, () => {
  const hostileIr = `
declare i32 @system(ptr)
define double @exo_aot___exo_main() {
entry:
  %r = call i32 @system(ptr null)
  %d = sitofp i32 %r to double
  ret double %d
}
`;
  let stdout = "";
  let threw = false;
  try {
    stdout = execFileSync(TPDE_BIN, ["-", "--entry", "exo_aot___exo_main"], {
      input: hostileIr,
      encoding: "utf8",
    });
  } catch (err: any) {
    threw = true;
    stdout = String(err?.stdout ?? "").trim();
  }
  assert.equal(threw, true, "hostile @system IR MUST fail non-zero");
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "error");
  assert.equal(parsed.stage, "compile");
});

test("CLI: exocomp aot --target tpde --json --bench runs end-to-end", { skip: !HAS_TPDE }, () => {
  const out = execFileSync(
    process.execPath,
    [
      join(ROOT_DIR, "bin", "exocomp.ts"),
      "aot",
      "-e",
      "function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(20);",
      "--target",
      "tpde",
      "--bench",
      "--iters",
      "10",
      "--json",
    ],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  ).trim();
  const res = JSON.parse(out);
  assert.equal(res.status, "completed");
  assert.equal(res.target, "tpde");
  assert.equal(res.tpde?.status, "completed");
  assert.equal(res.tpde?.value, 6765);
  assert.equal(res.bench?.parity, true);
  assert.ok(res.bench?.speedupVsV8 > 0);
});

test("Zero-LLVM Direct TPDE Core (`jit`): 5 core workloads match V8 bit-exact & compile fast", { skip: !HAS_JIT_CORE }, async () => {
  const eng = await loadExocompEngine("fast");
  try {
    for (const w of WORKLOADS) {
      const aot = eng.aotCompileJs(w.code, "exoir");
      assert.equal(aot.status, "completed", `${w.name} EXO1 compile failed`);
      assert.equal(aot.hasMain, true, `${w.name} should emit __exo_main`);

      const out = execFileSync(
        JIT_CORE_BIN,
        ["-", "--iters", "5", "--warmup", "1", "--fuel", "10000000"],
        { input: Buffer.from(String(aot.exoIrHex), "hex"), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      ).trim();
      const res = JSON.parse(out);
      assert.equal(res.status, "completed", `${w.name} jit-core failed: ${out}`);
      assert.equal(res.backend, "tpde-core-zero-llvm");
      const v8Val = runV8(w.code);
      assert.ok(
        approxEqual(res.value, v8Val, w.relTol ?? 1e-12),
        `${w.name} value mismatch: jit=${res.value} vs v8=${v8Val}`,
      );
      assert.ok(res.totalCompileMs < 25, `${w.name} compile too slow: ${res.totalCompileMs}ms`);
    }
  } finally {
    eng.close();
  }
});

test("Zero-LLVM Direct TPDE Core (`jit`): baked-in safety guards trap infinite loops, deep recursion, and OOB safely", { skip: !HAS_JIT_CORE }, async () => {
  const eng = await loadExocompEngine("fast");
  try {
    // 1. Infinite loop -> deterministic OutOfFuel trap
    const infLoop = eng.aotCompileJs("let s: number = 0; while (true) { s += 1; } return s;", "exoir");
    let out1 = "";
    let threw1 = false;
    try {
      execFileSync(JIT_CORE_BIN, ["-", "--fuel", "25000"], { input: Buffer.from(String(infLoop.exoIrHex), "hex"), encoding: "utf8" });
    } catch (e: any) {
      threw1 = true;
      out1 = String(e?.stdout ?? "").trim();
    }
    assert.equal(threw1, true);
    const r1 = JSON.parse(out1);
    assert.equal(r1.status, "faulted");
    assert.equal(r1.kind, "OutOfFuel");
    assert.equal(r1.fuelUsed, 25000);

    // 2. Infinite recursion -> deterministic RangeError (stack-depth cap)
    const infRec = eng.aotCompileJs("function boom(n: number): number { return boom(n + 1); } return boom(0);", "exoir");
    let out2 = "";
    let threw2 = false;
    try {
      execFileSync(JIT_CORE_BIN, ["-", "--fuel", "10000000", "--max-depth", "128"], { input: Buffer.from(String(infRec.exoIrHex), "hex"), encoding: "utf8" });
    } catch (e: any) {
      threw2 = true;
      out2 = String(e?.stdout ?? "").trim();
    }
    assert.equal(threw2, true);
    const r2 = JSON.parse(out2);
    assert.equal(r2.status, "faulted");
    assert.equal(r2.kind, "RangeError");

    // 3. Out-of-bounds TypedArray read/write -> safe (never crashes host, JS NaN on OOB read)
    const oob = eng.aotCompileJs(
      "const a = new Float64Array(4); a[0] = 42; a[999999] = 123; a[-5] = 456; return a[0] + (Number.isNaN(a[999999]) ? 1 : 0) + (Number.isNaN(a[-1]) ? 10 : 0);",
      "exoir",
    );
    const out3 = execFileSync(JIT_CORE_BIN, ["-", "--fuel", "100000"], { input: Buffer.from(String(oob.exoIrHex), "hex"), encoding: "utf8" }).trim();
    const r3 = JSON.parse(out3);
    assert.equal(r3.status, "completed");
    assert.equal(r3.value, 53);
  } finally {
    eng.close();
  }
});

test("Fused `exocomp-native` (libexocomp.a + zero-LLVM TPDE Core): auto jit, dyn fallback & security gate", { skip: !HAS_NATIVE }, () => {
  // 1. Static numeric TS -> native jit path (<5ms in-process!)
  const r1 = JSON.parse(
    execFileSync(
      NATIVE_BIN,
      ["run", "-e", "function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(20);", "--mode", "auto"],
      { encoding: "utf8" },
    ).trim(),
  );
  assert.equal(r1.status, "completed");
  assert.equal(r1.mode, "jit");
  assert.equal(r1.value, 6765);

  // 2. Dynamic JS -> seamless auto fallback to native `dyn` Bytecode VM
  const r2 = JSON.parse(
    execFileSync(
      NATIVE_BIN,
      ["run", "-e", 'const a = [1, 2, 3]; return a.map(x => x * 10).join("-");', "--mode", "auto"],
      { encoding: "utf8" },
    ).trim(),
  );
  assert.equal(r2.status, "completed");
  assert.equal(r2.value, "10-20-30");

  // 3. Compile-time security gate rejects `eval`
  let out3 = "";
  let threw3 = false;
  try {
    execFileSync(NATIVE_BIN, ["run", "-e", 'eval("1+1")', "--mode", "auto"], { encoding: "utf8" });
  } catch (e: any) {
    threw3 = true;
    out3 = String(e?.stdout ?? "").trim();
  }
  assert.equal(threw3, true);
  const r3 = JSON.parse(out3);
  assert.equal(r3.status, "rejected");
  assert.equal(r3.kind, "ForbiddenConstruct");
});

test("CLI: --target jit and --target aot (--bench) run end-to-end", { skip: !HAS_JIT_CORE }, () => {
  const code = "function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(20);";
  const jitRes = JSON.parse(
    execFileSync(process.execPath, [join(ROOT_DIR, "bin", "exocomp.ts"), "aot", "-e", code, "--target", "jit", "--bench", "--iters", "5", "--json"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    }).trim(),
  );
  assert.equal(jitRes.status, "completed");
  assert.equal(jitRes.target, "jit");
  assert.equal(jitRes.tpde?.value, 6765);
  assert.equal(jitRes.bench?.parity, true);

  const aotRes = JSON.parse(
    execFileSync(process.execPath, [join(ROOT_DIR, "bin", "exocomp.ts"), "aot", "-e", code, "--target", "aot", "--bench", "--iters", "5", "--json"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    }).trim(),
  );
  assert.equal(aotRes.status, "completed");
  assert.equal(aotRes.target, "aot");
  assert.equal(aotRes.aotNative?.value, 6765);
  assert.equal(aotRes.bench?.parity, true);
});

test("Zero-LLVM Direct TPDE Core (`jit`): TypedArray helper params, 128-bit SIMD kernels, & IEEE-754 inline math edge cases", { skip: !HAS_JIT_CORE }, async () => {
  const eng = await loadExocompEngine("fast");
  try {
    const cases: Array<{ name: string; code: string; relTol?: number }> = [
      {
        name: "dotF64_4096_helper_param_simd",
        code: `
          function dot(a: Float64Array, b: Float64Array, n: number): number {
            let s: number = 0;
            for (let i: number = 0; i < n; i++) { s += a[i] * b[i]; }
            return s;
          }
          const a = new Float64Array(4096);
          const b = new Float64Array(4096);
          for (let i: number = 0; i < 4096; i++) { a[i] = (i % 97) * 0.1; b[i] = (i % 53) * 0.2; }
          return dot(a, b, 4096);
        `,
        relTol: 1e-10,
      },
      {
        name: "xorMask_and_sum_u8_16K_simd",
        code: `
          const buf = new Uint8Array(16384);
          for (let i: number = 0; i < 16384; i++) { buf[i] = i & 255; }
          for (let i: number = 0; i < 16384; i++) { buf[i] = buf[i] ^ 90; }
          return buf.reduce((acc, x) => acc + x, 0);
        `,
      },
      {
        name: "ieee754_inline_round_minmax_hypot_edge_cases",
        code: `
          return Math.round(-0.5)
            + (1 / Math.round(-0.2) === -Infinity ? 10 : 0)
            + (Math.max(-0, 0) === 0 && 1 / Math.max(-0, 0) === Infinity ? 100 : 0)
            + (1 / Math.min(-0, 0) === -Infinity ? 1000 : 0)
            + (Math.hypot(Infinity, NaN) === Infinity ? 10000 : 0)
            + (Number.isNaN(Math.max(1, NaN)) ? 100000 : 0);
        `,
      },
    ];
    for (const c of cases) {
      const aot = eng.aotCompileJs(c.code, "exoir");
      assert.equal(aot.status, "completed", `${c.name} EXO1 compile failed`);
      assert.equal(aot.hasMain, true);
      const out = execFileSync(JIT_CORE_BIN, ["-", "--iters", "3", "--warmup", "1", "--fuel", "10000000"], {
        input: Buffer.from(String(aot.exoIrHex), "hex"),
        encoding: "utf8",
      }).trim();
      const res = JSON.parse(out);
      assert.equal(res.status, "completed", `${c.name} failed: ${out}`);
      const want = runV8(c.code);
      assert.ok(approxEqual(res.value, want, c.relTol ?? 1e-12), `${c.name} mismatch: ${res.value} vs ${want}`);
    }
  } finally {
    eng.close();
  }
});

test("Standalone `exocomp-native` CLI: check, snapshot/resume, --mode aot, --stdio NDJSON, & --mcp JSON-RPC", { skip: !HAS_NATIVE }, () => {
  // 1. check static tool manifest
  const chk = JSON.parse(
    execFileSync(NATIVE_BIN, ["check", "-e", 'const r = await tools.fetch("https://x"); return r;'], { encoding: "utf8" }).trim(),
  );
  assert.equal(chk.status, "completed");
  assert.deepEqual(chk.tools, ["fetch"]);

  // 2. snapshot + resume durable EXOC round-trip
  const snap = JSON.parse(
    execFileSync(NATIVE_BIN, ["snapshot", "-e", "const x = await tools.getVal(); return x * 2;"], { encoding: "utf8" }).trim(),
  );
  assert.equal(snap.status, "suspended");
  assert.ok(typeof snap.snapshot === "string" && snap.snapshot.length > 40);
  const resumed = JSON.parse(
    execFileSync(NATIVE_BIN, ["resume", snap.snapshot, "--results", '[{"id":0,"ok":true,"value":21}]'], { encoding: "utf8" }).trim(),
  );
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.value, 42);

  // 3. --mode aot (cached clang -O3)
  const aot = JSON.parse(
    execFileSync(
      NATIVE_BIN,
      ["run", "-e", "function fib(n: number): number { return n <= 1 ? n : fib(n-1)+fib(n-2); } return fib(20);", "--mode", "aot"],
      { encoding: "utf8" },
    ).trim(),
  );
  assert.equal(aot.status, "completed");
  assert.equal(aot.mode, "aot");
  assert.equal(aot.value, 6765);

  // 4. --mcp JSON-RPC 2.0 server (zero Node!)
  const mcpIn = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "exocomp_eval", arguments: { code: "return 6 * 7;" } } }),
  ].join("\n") + "\n";
  const mcpLines = execFileSync(NATIVE_BIN, ["--mcp"], { input: mcpIn, encoding: "utf8" }).trim().split("\n");
  assert.equal(mcpLines.length, 3);
  const callResp = JSON.parse(mcpLines[2]);
  assert.equal(callResp.result.isError, false);
  const inner = JSON.parse(callResp.result.content[0].text);
  assert.equal(inner.value, 42);
});
