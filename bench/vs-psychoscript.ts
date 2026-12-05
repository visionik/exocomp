#!/usr/bin/env node
/**
 * Exocomp vs Psychoscript (TS & Rust) + Node.js (V8) Head-to-Head Benchmark Suite
 *
 * Ports Psychoscript's published benchmark corpus:
 *   - 10 core VM workloads (numeric-loop, fib22, array-callbacks 50k, destructuring 50k,
 *     promise-fan-out 5k, tool-fan-out 1k, json-round-trip, generator-iteration,
 *     string-building, map-set-ops)
 *   - 3 TypedArray workloads (Float32Array fill 100k x 10, 4x4 matmul 10k, vertex transform 1k x 60)
 *   - 3 Plugin reducer workloads (reducer 226B, reducer-padded 3KB, reducer-100k 100KB)
 *   - Cold start (`return 1`) + binary footprint
 *
 * Usage:
 *   node --experimental-strip-types bench/vs-psychoscript.ts [--quick] [--json] [--filter <sub_str>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { createExocompSandbox } from "../src/sdk.ts";

const PURE_NATIVE = resolve("native/jit/exocomp-native");
const PURE_JIT = resolve("native/jit/exocomp-jit");
const DIST_WASM = resolve("dist/exocomp.wasm");

const args = process.argv.slice(2);
const quick = args.includes("--quick");
const jsonOut = args.includes("--json");
const filterIdx = args.indexOf("--filter");
const filterStr = filterIdx >= 0 ? (args[filterIdx + 1] ?? "") : "";

interface BenchCase {
  slug: string;
  category: "vm" | "typed" | "plugin";
  code: string;
  /** Published Psychoscript TS (Bun, Apple M5 Max) median ms for reference */
  psychoTsMs?: number;
  /** Published Psychoscript Rust (Apple M5 Max) median ms for reference */
  psychoRustMs?: number;
  /** Whether case uses tools.* async host calls */
  hasTools?: boolean;
  /** Tool mock map for both V8 and Exocomp */
  tools?: Record<string, (arg: any) => any>;
  /** Fuel budget override */
  fuel?: number;
  /** Max memory bytes override */
  maxMem?: number;
  /** Relative float tolerance */
  relTol?: number;
  /** Iterations for timing */
  iters: number;
}

function makeReducerSource(padHandlers: number): string {
  const lines: string[] = [
    `const event = { type: "command", name: "git.status" };`,
    `const state = { runs: 0 };`,
    `if (event.type === "init") return { state: { runs: 0 }, commands: [{ name: "git.status", key: "ctrl+g" }] };`,
  ];
  for (let i = 0; i < padHandlers; i++) {
    lines.push(
      `if (event.type === "command" && event.name === "git.cmd_${i}") { const s = await tools.git.status(); return { state: { runs: state.runs + 1, last: "git.cmd_${i}" }, slots: { statusbar: { text: "cmd_${i} " + s.branch + (s.dirty ? " *" : "") } } }; }`,
    );
  }
  lines.push(
    `if (event.type === "command" && event.name === "git.status") { const s = await tools.git.status(); return { state: { runs: state.runs + 1 }, slots: { statusbar: { text: s.branch + (s.dirty ? " *" : "") } } }; }`,
    `return { state };`,
  );
  return lines.join("\n");
}

const CASES: BenchCase[] = [
  {
    slug: "numeric-loop",
    category: "vm",
    psychoTsMs: 6.1,
    psychoRustMs: 4.3,
    fuel: 100_000_000,
    iters: quick ? 3 : 7,
    code: `let sum = 0;
for (let i = 0; i < 300000; i++) sum = (sum + i * 3) % 1000003;
return sum;`,
  },
  {
    slug: "closure-recursion-fib22",
    category: "vm",
    psychoTsMs: 2.0,
    psychoRustMs: 1.6,
    fuel: 100_000_000,
    iters: quick ? 3 : 7,
    code: `const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2));
return fib(22);`,
  },
  {
    slug: "array-callbacks-50k",
    category: "vm",
    psychoTsMs: 43.8,
    psychoRustMs: 11.3,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `const items = Array.from({ length: 50000 }, (_, i) => (i * 7919) % 50000);
const mapped = items.map((x) => x * 2).filter((x) => x % 3 !== 0);
const total = mapped.reduce((a, b) => a + b, 0);
const sorted = mapped.slice(0, 20000).sort((a, b) => a - b);
return [total, sorted[0], sorted[sorted.length - 1]];`,
  },
  {
    slug: "destructuring-spread-50k",
    category: "vm",
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `const pairs = Array.from({ length: 50000 }, (_, i) => [i, i * 2]);
let sum = 0;
for (const [a, b] of pairs) sum += a + b;
let copied = 0;
for (let i = 0; i < 20000; i++) copied += [...pairs[i], 1].length;
return [sum, copied];`,
  },
  {
    slug: "promise-fan-out-5k",
    category: "vm",
    psychoTsMs: 2.6,
    psychoRustMs: 0.9,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `const work = async (i) => { await null; return i * 2; };
const results = await Promise.all(Array.from({ length: 5000 }, (_, i) => work(i)));
return results.length;`,
  },
  {
    slug: "tool-fan-out-1k",
    category: "vm",
    psychoTsMs: 1.6,
    psychoRustMs: 0.5,
    hasTools: true,
    tools: { "echo": (x: any) => x?.id ?? 0 },
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `const results = await Promise.all(Array.from({ length: 1000 }, (_, i) => tools.echo({ id: i })));
return results.length;`,
  },
  {
    slug: "json-round-trip",
    category: "vm",
    psychoTsMs: 17.1,
    psychoRustMs: 11.5,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `const make = (depth) => depth === 0 ? { a: 1, b: "two", c: [1, 2, 3], d: null } : { left: make(depth - 1), right: make(depth - 1), list: [depth, String(depth)] };
let size = 0;
for (let i = 0; i < 20; i++) size += JSON.stringify(JSON.parse(JSON.stringify(make(9)))).length;
return size;`,
  },
  {
    slug: "generator-iteration",
    category: "vm",
    psychoTsMs: 2.2,
    psychoRustMs: 1.2,
    fuel: 100_000_000,
    iters: quick ? 2 : 5,
    code: `function* range(n) { for (let i = 0; i < n; i++) yield i; }
let sum = 0;
for (const x of range(50000)) sum += x;
return sum;`,
  },
  {
    slug: "string-building",
    category: "vm",
    psychoTsMs: 6.6,
    psychoRustMs: 3.2,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `let out = "";
for (let i = 0; i < 50000; i++) out += String.fromCharCode(97 + (i % 26));
const parts = [];
for (let i = 0; i < 20000; i++) parts.push(\`item-\${i}\`);
return out.length + parts.join(",").length;`,
  },
  {
    slug: "map-set-ops",
    category: "vm",
    psychoTsMs: 5.9,
    psychoRustMs: 4.7,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    iters: quick ? 2 : 5,
    code: `const map = new Map();
const set = new Set();
for (let i = 0; i < 30000; i++) { map.set("k" + (i % 5000), i); set.add(i % 7000); }
let sum = 0;
for (const [k, v] of map) sum += v;
for (const v of set) sum += v;
for (let i = 0; i < 5000; i++) { map.delete("k" + i); set.delete(i); }
return sum + map.size + set.size;`,
  },
  {
    slug: "f32-fill-100kx10",
    category: "typed",
    psychoRustMs: 28.8,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    relTol: 1e-4,
    iters: quick ? 3 : 7,
    code: `const n = 100000;
const a = new Float32Array(n);
let sum = 0;
for (let round = 0; round < 10; round++) {
  for (let i = 0; i < n; i++) a[i] = i * 0.5 + round;
  for (let i = 0; i < n; i++) sum += a[i];
}
return sum;`,
  },
  {
    slug: "f32-matmul-4x4-10k",
    category: "typed",
    psychoRustMs: 23.6,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    relTol: 1e-4,
    iters: quick ? 3 : 7,
    code: `const count = 10000;
const out = new Float32Array(16);
const a = new Float32Array(16);
const b = new Float32Array(16);
for (let i = 0; i < 16; i++) {
  a[i] = (i % 5) * 0.25;
  b[i] = (i % 3) - 1;
}
const multiply = (out, a, b) => {
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = s;
    }
  }
};
let check = 0;
for (let i = 0; i < count; i++) {
  b[0] = i * 0.001;
  multiply(out, a, b);
  check += out[0] + out[15];
}
return check;`,
  },
  {
    slug: "vertex-transform-1kx60",
    category: "typed",
    psychoRustMs: 10.6,
    fuel: 100_000_000,
    maxMem: 64 * 1024 * 1024,
    relTol: 1e-4,
    iters: quick ? 3 : 7,
    code: `const n = 1000;
const positions = new Float32Array(n * 3);
for (let i = 0; i < n; i++) {
  positions[i * 3] = Math.cos(i);
  positions[i * 3 + 1] = Math.sin(i);
  positions[i * 3 + 2] = i / n;
}
const out = new Float32Array(n * 3);
const m = new Float32Array(16);
let check = 0;
for (let frame = 0; frame < 60; frame++) {
  const t = frame / 60;
  const c = Math.cos(t);
  const s = Math.sin(t);
  m[0] = c; m[1] = s; m[4] = -s; m[5] = c; m[10] = 1; m[15] = 1; m[14] = -t;
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    out[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    out[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  check += out[0] + out[n * 3 - 1];
}
return check;`,
  },
  {
    slug: "plugin-reducer-small",
    category: "plugin",
    psychoTsMs: 0.077,
    psychoRustMs: 0.023,
    hasTools: true,
    tools: { "git.status": () => ({ branch: "main", dirty: true }) },
    fuel: 1_000_000,
    iters: quick ? 5 : 20,
    code: makeReducerSource(0),
  },
  {
    slug: "plugin-reducer-padded",
    category: "plugin",
    psychoTsMs: 0.155,
    psychoRustMs: 0.048,
    hasTools: true,
    tools: { "git.status": () => ({ branch: "main", dirty: true }) },
    fuel: 1_000_000,
    iters: quick ? 5 : 20,
    code: makeReducerSource(11),
  },
  {
    slug: "plugin-reducer-100k",
    category: "plugin",
    psychoTsMs: 3.763,
    psychoRustMs: 0.87,
    hasTools: true,
    tools: { "git.status": () => ({ branch: "main", dirty: true }) },
    fuel: 10_000_000,
    iters: quick ? 2 : 5,
    code: makeReducerSource(408),
  },
];

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function valsEqual(a: unknown, b: unknown, relTol = 1e-9): boolean {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    if (a === b) return true;
    const scale = Math.max(1, Math.abs(a), Math.abs(b));
    return Math.abs(a - b) <= scale * relTol;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

async function runV8(c: BenchCase): Promise<{ value: unknown; ms: number }> {
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  const toolsObj: Record<string, any> = {};
  if (c.tools) {
    for (const [k, fn] of Object.entries(c.tools)) {
      const parts = k.replace(/^tools\./, "").split(".");
      let cur = toolsObj;
      for (let i = 0; i < parts.length - 1; i++) {
        cur[parts[i]!] ??= {};
        cur = cur[parts[i]!];
      }
      cur[parts[parts.length - 1]!] = async (arg: any) => fn(arg);
    }
  }
  const fn = new AsyncFn("tools", c.code);
  const warmVal = await fn(toolsObj);
  const times: number[] = [];
  for (let i = 0; i < c.iters; i++) {
    const t0 = performance.now();
    await fn(toolsObj);
    times.push(performance.now() - t0);
  }
  return { value: warmVal, ms: median(times) };
}

function measureColdStart(): { exocompNativeMs: number | null; nodeMs: number } {
  const runs = quick ? 5 : 15;
  const nodeTimes: number[] = [];
  execFileSync(process.execPath, ["-e", "1"]);
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    execFileSync(process.execPath, ["-e", "process.stdout.write('1')"], { stdio: "pipe" });
    nodeTimes.push(performance.now() - t0);
  }
  let exoMs: number | null = null;
  if (existsSync(PURE_NATIVE)) {
    execFileSync(PURE_NATIVE, ["eval", "-e", "return 1;"], { stdio: "pipe" });
    const exoTimes: number[] = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      execFileSync(PURE_NATIVE, ["eval", "-e", "return 1;"], { stdio: "pipe" });
      exoTimes.push(performance.now() - t0);
    }
    exoMs = median(exoTimes);
  }
  return { exocompNativeMs: exoMs, nodeMs: median(nodeTimes) };
}

interface RowResult {
  slug: string;
  category: string;
  v8Ms: number;
  exoNativeMs: number | null;
  exoNativeBackend: string;
  exoNativeStatus: string;
  exoWasmHybridMs: number | null;
  exoWasmBackend: string;
  exoWasmStatus: string;
  psychoTsMs?: number;
  psychoRustMs?: number;
}

async function main() {
  const selected = CASES.filter((c) => !filterStr || c.slug.includes(filterStr));
  const cold = measureColdStart();
  const sizes = {
    exocompNativeBytes: existsSync(PURE_NATIVE) ? statSync(PURE_NATIVE).size : 0,
    exocompJitBytes: existsSync(PURE_JIT) ? statSync(PURE_JIT).size : 0,
    distWasmBytes: existsSync(DIST_WASM) ? statSync(DIST_WASM).size : 0,
  };

  let sb = await createExocompSandbox({
    defaultFuel: 100_000_000,
    defaultMaxMem: 64 * 1024 * 1024,
  });

  const rows: RowResult[] = [];
  try {
    for (const c of selected) {
      if (c.slug === "string-building" || c.slug === "f32-fill-100kx10") {
        // Fresh WASM linear memory after heavy multi-iteration allocation benchmarks
        sb.close();
        sb = await createExocompSandbox({
          defaultFuel: 100_000_000,
          defaultMaxMem: 64 * 1024 * 1024,
        });
      }
      const v8 = await runV8(c);
      let nativeMs: number | null = null;
      let nativeBackend = "-";
      let nativeStatus = "skip";
      let wasmMs: number | null = null;
      let wasmBackend = "-";
      let wasmStatus = "skip";

      if (c.hasTools) {
        // 1. Exocomp Native (`dyn-native` over warm stdio daemon)
        if (existsSync(PURE_NATIVE)) {
          try {
            const warmN = await sb.runAgentNative(c.code, c.tools!, {
              fuel: c.fuel ?? 100_000_000,
              maxMem: c.maxMem ?? 64 * 1024 * 1024,
            });
            nativeBackend = "dyn-native";
            if (warmN.status === "completed" && valsEqual(warmN.value, v8.value, c.relTol)) {
              const ts: number[] = [];
              const inProc: number[] = [];
              for (let i = 0; i < c.iters; i++) {
                const t0 = performance.now();
                const r: any = await sb.runAgentNative(c.code, c.tools!, {
                  fuel: c.fuel ?? 100_000_000,
                  maxMem: c.maxMem ?? 64 * 1024 * 1024,
                });
                ts.push(performance.now() - t0);
                if (typeof r.runUs === "number" && r.runUs > 0) inProc.push(r.runUs / 1000);
              }
              nativeMs = inProc.length > 0 ? median(inProc) : median(ts);
              nativeStatus = "OK";
            } else {
              nativeStatus = warmN.status === "completed" ? `MISMATCH(${JSON.stringify(warmN.value).slice(0, 28)})` : `${warmN.status}:${(warmN as any).kind ?? (warmN as any).message ?? ""}`.slice(0, 44);
            }
          } catch (err: any) {
            nativeStatus = `ERR:${String(err?.message ?? err).slice(0, 36)}`;
          }
        }
        // 2. Exocomp WASM (`dyn-wasm`)
        try {
          const warm = await sb.runAgent(c.code, c.tools!, {
            fuel: c.fuel ?? 100_000_000,
            maxMem: c.maxMem ?? 64 * 1024 * 1024,
          });
          if (warm.status === "completed" && valsEqual(warm.value, v8.value, c.relTol)) {
            const ts: number[] = [];
            for (let i = 0; i < c.iters; i++) {
              const t0 = performance.now();
              await sb.runAgent(c.code, c.tools!, {
                fuel: c.fuel ?? 100_000_000,
                maxMem: c.maxMem ?? 64 * 1024 * 1024,
              });
              ts.push(performance.now() - t0);
            }
            wasmMs = median(ts);
            wasmBackend = "dyn-wasm";
            wasmStatus = "OK";
          } else {
            wasmStatus = warm.status === "completed" ? `MISMATCH(${JSON.stringify(warm.value).slice(0, 32)})` : `${warm.status}:${(warm as any).kind ?? (warm as any).message ?? ""}`.slice(0, 44);
          }
        } catch (err: any) {
          wasmStatus = `TRAP:${String(err?.message ?? err).slice(0, 36)}`;
          sb.close();
          sb = await createExocompSandbox({ defaultFuel: 100_000_000, defaultMaxMem: 64 * 1024 * 1024 });
        }
      } else {
        // 1. Exocomp Native (`auto` -> Pure-Verin JIT AVX2+FMA or native dyn VM)
        if (existsSync(PURE_NATIVE)) {
          try {
            const warmN = await sb.evalNativeJit(c.code, {
              mode: "auto",
              fuel: c.fuel ?? 100_000_000,
              maxMem: c.maxMem ?? 64 * 1024 * 1024,
            });
            nativeBackend = String((warmN as any).backend ?? "dyn");
            if (warmN.status === "completed" && valsEqual(warmN.value, v8.value, c.relTol)) {
              const ts: number[] = [];
              const inProcTimes: number[] = [];
              for (let i = 0; i < c.iters; i++) {
                const t0 = performance.now();
                const r = await sb.evalNativeJit(c.code, {
                  mode: "auto",
                  fuel: c.fuel ?? 100_000_000,
                  maxMem: c.maxMem ?? 64 * 1024 * 1024,
                });
                ts.push(performance.now() - t0);
                if (typeof (r as any).runUs === "number") {
                  inProcTimes.push((r as any).runUs / 1000);
                }
              }
              nativeMs = inProcTimes.length === c.iters ? median(inProcTimes) : median(ts);
              nativeStatus = "OK";
            } else {
              nativeStatus =
                warmN.status === "completed"
                  ? `MISMATCH(got=${JSON.stringify(warmN.value).slice(0, 24)})`
                  : `${warmN.status}:${(warmN as any).kind ?? (warmN as any).message ?? ""}`.slice(0, 44);
            }
          } catch (err: any) {
            nativeStatus = `TRAP:${String(err?.message ?? err).slice(0, 36)}`;
            sb.close();
            sb = await createExocompSandbox({ defaultFuel: 100_000_000, defaultMaxMem: 64 * 1024 * 1024 });
          }
        }

        // 2. Exocomp WASM Hybrid (Tier 1 WASM SIMD AOT -> Tier 0 WASM VM)
        try {
          const warmW = await sb.evalHybrid(c.code, {
            fuel: c.fuel ?? 100_000_000,
            maxMem: c.maxMem ?? 64 * 1024 * 1024,
          });
          wasmBackend = String((warmW as any).tier ?? "tier0");
          if (warmW.status === "completed" && valsEqual(warmW.value, v8.value, c.relTol)) {
            const ts: number[] = [];
            for (let i = 0; i < c.iters; i++) {
              const t0 = performance.now();
              await sb.evalHybrid(c.code, {
                fuel: c.fuel ?? 100_000_000,
                maxMem: c.maxMem ?? 64 * 1024 * 1024,
              });
              ts.push(performance.now() - t0);
            }
            wasmMs = median(ts);
            wasmStatus = "OK";
          } else {
            wasmStatus =
              warmW.status === "completed"
                ? `MISMATCH(got=${JSON.stringify(warmW.value).slice(0, 24)})`
                : `${warmW.status}:${(warmW as any).kind ?? (warmW as any).message ?? ""}`.slice(0, 44);
          }
        } catch (err: any) {
          wasmStatus = `TRAP:${String(err?.message ?? err).slice(0, 36)}`;
          sb.close();
          sb = await createExocompSandbox({ defaultFuel: 100_000_000, defaultMaxMem: 64 * 1024 * 1024 });
        }
      }

      rows.push({
        slug: c.slug,
        category: c.category,
        v8Ms: v8.ms,
        exoNativeMs: nativeMs,
        exoNativeBackend: nativeBackend,
        exoNativeStatus: nativeStatus,
        exoWasmHybridMs: wasmMs,
        exoWasmBackend: wasmBackend,
        exoWasmStatus: wasmStatus,
        psychoTsMs: c.psychoTsMs,
        psychoRustMs: c.psychoRustMs,
      });
    }
  } finally {
    await sb.close();
  }

  if (jsonOut) {
    console.log(JSON.stringify({ cold, sizes, rows }, null, 2));
    return;
  }

  console.log("=== EXOCOMP vs PSYCHOSCRIPT BENCHMARK ===");
  console.log(
    `Cold Start (return 1): exocomp-native=${cold.exocompNativeMs?.toFixed(2) ?? "n/a"} ms | node=${cold.nodeMs.toFixed(2)} ms | Psychoscript Rust (M5 ref)=2.00 ms | Psychoscript TS/Bun (M5 ref)=68.20 ms`,
  );
  console.log(
    `Footprint: exocomp-native=${(sizes.exocompNativeBytes / 1048576).toFixed(2)} MiB | exocomp-jit=${(sizes.exocompJitBytes / 1024).toFixed(1)} KiB | exocomp.wasm=${(sizes.distWasmBytes / 1048576).toFixed(2)} MiB | Psychoscript Rust=10.80 MiB`,
  );
  console.log("");
  console.log(
    `${"Workload".padEnd(26)} | ${"V8(ms)".padStart(8)} | ${"ExoNat(ms)".padStart(10)} | ${"NatTier".padEnd(14)} | ${"ExoWasm(ms)".padStart(11)} | ${"WasmTier".padEnd(9)} | ${"PsyTS*".padStart(7)} | ${"PsyRs*".padStart(7)} | Status`,
  );
  console.log("-".repeat(126));
  for (const r of rows) {
    const natStr = r.exoNativeMs !== null ? r.exoNativeMs.toFixed(3) : "-";
    const wasmStr = r.exoWasmHybridMs !== null ? r.exoWasmHybridMs.toFixed(3) : "-";
    const pts = r.psychoTsMs !== undefined ? r.psychoTsMs.toFixed(2) : "-";
    const prs = r.psychoRustMs !== undefined ? r.psychoRustMs.toFixed(2) : "-";
    const st =
      r.exoNativeStatus === "OK" && r.exoWasmStatus === "OK"
        ? "ALL OK"
        : `nat=${r.exoNativeStatus} wasm=${r.exoWasmStatus}`;
    console.log(
      `${r.slug.padEnd(26)} | ${r.v8Ms.toFixed(3).padStart(8)} | ${natStr.padStart(10)} | ${r.exoNativeBackend.padEnd(14)} | ${wasmStr.padStart(11)} | ${r.exoWasmBackend.padEnd(9)} | ${pts.padStart(7)} | ${prs.padStart(7)} | ${st}`,
    );
  }
  console.log("\n* PsyTS / PsyRs columns are Psychoscript's published Apple M5 Max reference medians (rust/bench/RESULTS.md).");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
