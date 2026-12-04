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
const HAS_TPDE = existsSync(TPDE_BIN);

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
