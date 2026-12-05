#!/usr/bin/env node
/**
 * Exocomp CLI & CORE-style `--stdio` NDJSON Code Mode Host Bridge.
 *
 * Subcommands:
 *   exocomp eval '<ts|js>' [--fuel N] [--max-mem N] [--json] [--engine fast|safe]
 *   exocomp run <file.ts>  [--fuel N] [--max-mem N] [--json] [--engine fast|safe]
 *   exocomp check <file.ts> [--json]
 *   exocomp --stdio        (persistent NDJSON protocol for AI Agent Code Mode)
 *   exocomp --help | --version
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createWasmRtMachine } from "/home/visionik/projects/statescript/dist/wasm-rt.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const SRC_DIR = join(ROOT_DIR, "src");
const ENTRY_FILE = join(SRC_DIR, "exocomp.verin");
const CACHE_DIR = join(ROOT_DIR, ".exocomp-cache");
const VERSION = "0.1.0";

export interface ExocompEnvelope {
  status: "completed" | "faulted" | "rejected" | "suspended" | "yielded" | "aborted";
  value?: unknown;
  kind?: string;
  message?: string;
  line?: number;
  col?: number;
  fuelUsed?: number;
  remainingFuel?: number;
  reason?: string;
  memBytes?: number;
  hint?: string;
  tools?: string[];
  calls?: Array<{ id: number; name: string; args: unknown[] }>;
  fnCount?: number;
  codeCount?: number;
}

/** Deterministic Agent-Experience (AX) remediation hints for Exocomp errors. */
export function axHintForEnvelope(env: ExocompEnvelope): string | undefined {
  if (env.status === "completed") return undefined;
  const msg = env.message ?? "";
  const kind = env.kind ?? "";
  if (kind === "ForbiddenConstruct") {
    if (msg.includes("eval") || msg.includes("Function")) {
      return "Dynamic code generation is disabled in Exocomp. Express logic statically using functions, maps, or data-driven dispatch.";
    }
    if (msg.includes("__proto__")) {
      return "__proto__ mutation is blocked to prevent prototype pollution. Use Object.create(proto) or plain objects/Maps instead.";
    }
    if (msg.includes("with")) {
      return "'with' statements are forbidden in strict-only Exocomp. Destructure properties explicitly: const { a, b } = obj;";
    }
    if (msg.includes("import")) {
      return "Dynamic import() is disabled in zero-capability isolates. Use pre-bound host tools or inline TypeScript helpers.";
    }
    return "Rewrite without forbidden dynamic/sloppy JS constructs (SPEC Section 2.4).";
  }
  if (kind === "FuelExhausted") {
    return "Execution hit the deterministic fuel budget. Check for unbounded loops/recursion or pass a higher --fuel limit.";
  }
  if (kind === "OutOfMemory") {
    return "Isolate exceeded --max-mem heap cap. Reduce allocation size or pass a higher --max-mem byte budget.";
  }
  if (kind === "UncaughtException" && msg.includes("Maximum call stack")) {
    return "Call depth exceeded 256 frames. Convert deep recursion to an iterative loop.";
  }
  if (kind === "SyntaxError") {
    return "Check strict ES2023+/TypeScript syntax near the reported line and column.";
  }
  return undefined;
}

function walkHash(dir: string, h: ReturnType<typeof createHash>) {
  const entries = readdirSync(dir).sort();
  for (const name of entries) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkHash(full, h);
    } else if (name.endsWith(".verin")) {
      h.update(full);
      h.update(readFileSync(full));
    }
  }
}

function hashSourceTree(dir: string): string {
  const h = createHash("sha256");
  walkHash(dir, h);
  return h.digest("hex").slice(0, 16);
}

/** Load or compile Exocomp WASM with content-addressed disk cache (<200ms warm startup!). */
export async function loadExocompEngine(mode: "fast" | "safe" = "fast") {
  const hash = hashSourceTree(SRC_DIR);
  const cacheFile = join(CACHE_DIR, `exocomp-${mode}-nf-${hash}.wasm`);
  let wasm: Uint8Array;
  let cacheHit = false;

  if (existsSync(cacheFile)) {
    wasm = new Uint8Array(readFileSync(cacheFile));
    cacheHit = true;
  } else {
    const { compile } = await import("/home/visionik/projects/statescript/dist/index.js");
    const src = readFileSync(ENTRY_FILE, "utf8");
    const compiled =
      mode === "fast"
        ? compile(src, { baseDir: SRC_DIR, mode: "fast", runtime: "wasm-rt", fuelMetering: "off" })
        : compile(src, { baseDir: SRC_DIR, mode: "safe" });
    wasm = compiled.wasm;
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(cacheFile, wasm);
  }

  let machine: any;
  if (mode === "fast") {
    machine = createWasmRtMachine(wasm, {}, undefined, { fuelLimit: 2_147_483_647 });
  } else {
    const { createLiveMachine } = await import("/home/visionik/projects/statescript/dist/host.js");
    machine = createLiveMachine(wasm, {}, { fuelLimit: 2_147_483_647 });
  }

  const bcCache = new Map<string, Uint8Array>();
  const BC_CACHE_MAX = 64;
  function getCachedBytecode(code: string): Uint8Array | string {
    const hit = bcCache.get(code);
    if (hit) {
      bcCache.delete(code);
      bcCache.set(code, hit);
      return hit;
    }
    const raw = machine.view("compileBytecodeJs", code);
    const buf = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(raw as ArrayLike<number>);
    if (buf.length > 0 && buf[0] === 0x7b /* '{' */) {
      return new TextDecoder("utf-8").decode(buf);
    }
    if (buf.length >= 16 && buf[0] === 69 && buf[1] === 88 && buf[2] === 79 && buf[3] === 66) {
      if (bcCache.size >= BC_CACHE_MAX) {
        const oldest = bcCache.keys().next().value;
        if (oldest !== undefined) bcCache.delete(oldest);
      }
      bcCache.set(code, buf);
      return buf;
    }
    return "";
  }

  return {
    mode,
    cacheHit,
    wasmBytes: wasm.length,
    evalJs(code: string, fuel = 100_000, maxMem = 4 * 1024 * 1024): ExocompEnvelope {
      const bc = getCachedBytecode(code);
      const raw =
        typeof bc === "string"
          ? bc.length > 0
            ? bc
            : String(machine.view("evalJs", code, fuel, maxMem))
          : String(machine.view("evalCompiledJs", bc, "", fuel, maxMem));
      const env = JSON.parse(raw) as ExocompEnvelope;
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      return env;
    },
    evalWithToolsJs(code: string, toolResultsJson = "[]", fuel = 100_000, maxMem = 4 * 1024 * 1024): ExocompEnvelope {
      const bc = getCachedBytecode(code);
      const raw =
        typeof bc === "string"
          ? bc.length > 0
            ? bc
            : String(machine.view("evalWithTools", code, toolResultsJson, fuel, maxMem))
          : String(machine.view("evalCompiledJs", bc, toolResultsJson, fuel, maxMem));
      const env = JSON.parse(raw) as ExocompEnvelope;
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      return env;
    },
    checkJs(code: string): ExocompEnvelope {
      // If `checkJs` view exists on the compiled engine, invoke it directly; otherwise parse+verify via fuel=0 check
      try {
        const raw = String(machine.view("checkJs", code));
        const env = JSON.parse(raw) as ExocompEnvelope;
        const hint = axHintForEnvelope(env);
        if (hint) env.hint = hint;
        return env;
      } catch {
        const env = this.evalJs(code, 1, 4 * 1024 * 1024);
        if (env.status === "rejected") return env;
        return { status: "completed", value: true, tools: [] };
      }
    },
    inspectJs(code: string): any {
      const raw = String(machine.view("inspectJs", code));
      const env = JSON.parse(raw);
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      return env;
    },
    snapshotJs(code: string, toolResultsJson = "[]", fuel = 100_000, maxMem = 4 * 1024 * 1024): any {
      const raw = String(machine.view("snapshotJs", code, toolResultsJson, fuel, maxMem));
      const env = JSON.parse(raw);
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      return env;
    },
    resumeJs(snapHex: string, newToolResultsJson = "[]", fuel = 100_000, maxMem = 4 * 1024 * 1024): any {
      const raw = String(machine.view("resumeJs", snapHex, newToolResultsJson, fuel, maxMem));
      const env = JSON.parse(raw);
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      return env;
    },
    aotCompileJs(code: string, target: string = "wasm"): any {
      const raw = String(machine.view("aotCompileJs", code, target));
      const env = JSON.parse(raw);
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      return env;
    },
    sessionCreateJs(maxMem = 4 * 1024 * 1024, metadataJson = "null"): Uint8Array {
      const raw = machine.view("sessionCreateJs", maxMem, metadataJson);
      return raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(raw as ArrayLike<number>);
    },
    sessionEvalJs(
      stateBytes: Uint8Array,
      code: string,
      toolResultsJson = "",
      fuel = 100_000,
      maxMem = 4 * 1024 * 1024,
    ): { envelope: ExocompEnvelope; stateBytes: Uint8Array | null } {
      return this.sessionEvalSliceJs(stateBytes, code, toolResultsJson, fuel, 0, maxMem);
    },
    sessionEvalSliceJs(
      stateBytes: Uint8Array,
      code: string,
      toolResultsJson = "",
      fuel = 100_000,
      sliceFuel = 0,
      maxMem = 4 * 1024 * 1024,
    ): { envelope: ExocompEnvelope; stateBytes: Uint8Array | null } {
      const raw = machine.view("sessionEvalSliceJs", stateBytes, code, toolResultsJson, fuel, sliceFuel, maxMem);
      const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayLike<number>);
      if (buf.length < 4) {
        return { envelope: { status: "faulted", kind: "SessionError", message: "Empty session reply" }, stateBytes: null };
      }
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const jsonLen = dv.getUint32(0, true);
      const jsonText = new TextDecoder("utf-8").decode(buf.subarray(4, 4 + jsonLen));
      const env = JSON.parse(jsonText) as ExocompEnvelope;
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      const nextState = buf.length > 4 + jsonLen ? new Uint8Array(buf.subarray(4 + jsonLen)) : null;
      return { envelope: env, stateBytes: nextState };
    },
    sessionCallJs(
      stateBytes: Uint8Array,
      fnName: string,
      argsJson = "[]",
      toolResultsJson = "",
      fuel = 100_000,
      maxMem = 4 * 1024 * 1024,
    ): { envelope: ExocompEnvelope; stateBytes: Uint8Array | null } {
      return this.sessionCallSliceJs(stateBytes, fnName, argsJson, toolResultsJson, fuel, 0, maxMem);
    },
    sessionCallSliceJs(
      stateBytes: Uint8Array,
      fnName: string,
      argsJson = "[]",
      toolResultsJson = "",
      fuel = 100_000,
      sliceFuel = 0,
      maxMem = 4 * 1024 * 1024,
    ): { envelope: ExocompEnvelope; stateBytes: Uint8Array | null } {
      const raw = machine.view("sessionCallSliceJs", stateBytes, fnName, argsJson, toolResultsJson, fuel, sliceFuel, maxMem);
      const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayLike<number>);
      if (buf.length < 4) {
        return { envelope: { status: "faulted", kind: "SessionError", message: "Empty session reply" }, stateBytes: null };
      }
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const jsonLen = dv.getUint32(0, true);
      const jsonText = new TextDecoder("utf-8").decode(buf.subarray(4, 4 + jsonLen));
      const env = JSON.parse(jsonText) as ExocompEnvelope;
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      const nextState = buf.length > 4 + jsonLen ? new Uint8Array(buf.subarray(4 + jsonLen)) : null;
      return { envelope: env, stateBytes: nextState };
    },
    sessionResumeJs(
      stateBytes: Uint8Array,
      toolResultsJson = "",
      fuel = 0,
      sliceFuel = 0,
      maxMem = 4 * 1024 * 1024,
    ): { envelope: ExocompEnvelope; stateBytes: Uint8Array | null } {
      const raw = machine.view("sessionResumeJs", stateBytes, toolResultsJson, fuel, sliceFuel, maxMem);
      const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayLike<number>);
      if (buf.length < 4) {
        return { envelope: { status: "faulted", kind: "SessionError", message: "Empty session reply" }, stateBytes: null };
      }
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const jsonLen = dv.getUint32(0, true);
      const jsonText = new TextDecoder("utf-8").decode(buf.subarray(4, 4 + jsonLen));
      const env = JSON.parse(jsonText) as ExocompEnvelope;
      const hint = axHintForEnvelope(env);
      if (hint) env.hint = hint;
      const nextState = buf.length > 4 + jsonLen ? new Uint8Array(buf.subarray(4 + jsonLen)) : null;
      return { envelope: env, stateBytes: nextState };
    },
    sessionVerifyJs(stateBytes: Uint8Array): any {
      const raw = String(machine.view("sessionVerifyJs", stateBytes));
      return JSON.parse(raw);
    },
    close() {
      (machine as any)?.destroy?.();
    },
  };
}

function printHelp() {
  console.log(`Exocomp v${VERSION} — Safer, native-TypeScript JS runtime for AI Agent Code Mode (caps: none)

Usage:
  exocomp eval '<code>' [options]          Evaluate TypeScript or JavaScript directly
  exocomp run <file.ts> [options]          Execute a .ts or .js file directly
  exocomp check <file.ts|dir> [--json]     Static syntax, security, verifier & tool manifest check (file or dir)
  exocomp inspect <file.ts|-e 'code'>      Inspect verified bytecode, Type Sidecar & tool manifest
  exocomp bench <file.ts|-e 'code'>        Run warmup + N-iter microbenchmark (--compare-v8 for V8/AOT)
  exocomp aot <file.ts|-e 'code'>          Phase 5 TS-guided AOT compile to .wasm/.ll (--bench for speedup)
  exocomp diff <file.ts|-e 'code'>         Differential parity check: Exocomp vs Node.js V8 oracle
  exocomp repl [options]                   Interactive strict-TS/JS REPL (:inspect, :check, :aot, :fuel)
  exocomp watch <file.ts> [--aot] [--json] Live file-watch strict-TS runner (re-evaluates on save)
  exocomp test <dir|file.ts> [options]     Run .ts/.js scripts in zero-cap isolates (--diff --aot --filter --fail-fast)
  exocomp trace <file.ts|-e 'code'>        Execution telemetry + Type Sidecar & Tier 1 AOT advisor
  exocomp explain <file.ts|-e 'code'>      Explain Tier 1 AOT/SIMD eligibility vs Tier 0 fallback + hints
  exocomp profile <file.ts|-e 'code'>      Unified Tier 0 / Tier 1 AOT+SIMD / V8 performance & fuel profiler
  exocomp snapshot <file.ts|-e 'code'>     Run to tool suspension & write SPEC 12 EXOC .exoc snapshot
  exocomp resume <snap.exoc> [options]     Verify SHA-256 & resume a suspended .exoc snapshot
  exocomp dts <file.ts|-e 'code'>          Generate TypeScript ambient tools .d.ts from SPEC 5.2 manifest
  exocomp init [dir] [--force] [--json]    Scaffold a zero-dep TypeScript Code Mode + SIMD starter project
  exocomp serve [--port 8787] [options]    Local HTTP JSON Code Mode sandbox server (caps: none)
  exocomp doctor [--json]                  Verify runtime, toolchain, security gate, NFA & WASM AOT
  exocomp completion bash|zsh|fish         Print shell tab-completion script
  exocomp --stdio [options]                Persistent CORE-style NDJSON Code Mode protocol
  exocomp --mcp [options]                  Model Context Protocol (MCP) JSON-RPC 2.0 stdio server

Options:
  --fuel <n>          Deterministic fuel budget (default: 100000)
  --max-mem <bytes>   Hard isolate memory cap in bytes (default: 4194304)
  --iters <n>         Benchmark iterations for 'bench' / 'aot --bench' (default: 20)
  --compare-v8        Compare Exocomp Tier 0 & Tier 1 WASM AOT against Node.js V8 on 'bench'
  --force             Overwrite existing starter files on 'init'
  --filter <substr>   Run only matching filenames in 'test'
  --fail-fast         Stop on first failure in 'test'
  --target wasm|exoj|jit|aot  Backend target for 'aot' command (default: wasm; exoj=Pure-Verin JIT, jit=TPDE, aot=LLVM)
  --strict-math               Disable FMA contraction & coupled-FMA substitution (strict IEEE-754)
  --run                       Compile & execute natively (for --target exoj or --target aot)
  --bench             Run Tier 0 VM vs Tier 1 WASM AOT vs V8 speedup benchmark on 'aot'
  --results <json>    JSON array of host tool results for 'snapshot' / 'resume'
  --port <n>          HTTP port for 'serve' (default: 8787; 0 for ephemeral)
  --host <addr>       HTTP bind host for 'serve' (default: 127.0.0.1)
  --cors              Enable permissive CORS headers & OPTIONS preflight on 'serve'
  --token <secret>    Require 'Authorization: Bearer <secret>' on POST endpoints in 'serve'
  --out <path>        Write emitted .wasm, .ll, or .exoc binary to disk
  --engine fast|safe  Select Fast i64 WASM (default) or Safe WASM engine
  --aot               Enable hybrid Tier 1 WASM AOT (__exo_main) with sound Tier 0 fallback
  --json              Emit SPEC Section 13.2 compact JSON envelope
  --help, -h          Show this help message
  --version, -v       Show version (pass --json for machine-readable build & capability info)
`);
}

function parseFlagNum(args: string[], flag: string, fallback: number): number {
  const i = args.indexOf(flag);
  if (i >= 0 && i + 1 < args.length) {
    const n = Number(args[i + 1]);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return fallback;
}

function formatHuman(env: ExocompEnvelope, elapsedMs: number): string {
  if (env.status === "completed") {
    const valStr = typeof env.value === "string" ? env.value : JSON.stringify(env.value);
    const meta = `ok · ${env.fuelUsed ?? 0} fuel · ${elapsedMs.toFixed(2)}ms · ${env.memBytes ?? 0}B`;
    return `${valStr}\n[${meta}]`;
  }
  const loc = env.line ? ` at line ${env.line}${env.col ? `:${env.col}` : ""}` : "";
  const lines = [`${env.status.toUpperCase()} [${env.kind ?? "Error"}]${loc}: ${env.message ?? ""}`];
  if (env.hint) lines.push(`  hint: ${env.hint}`);
  return lines.join("\n");
}

async function runStdioServer(mode: "fast" | "safe", defaultFuel: number, defaultMaxMem: number) {
  const tStart = performance.now();
  const eng = await loadExocompEngine(mode);
  const evalHybrid = createHybridEvaluator(eng);
  let evals = 0;
  let tier0Evals = 0;
  let tier1Evals = 0;
  let aotCacheHits = 0;
  let totalFuel = 0;
  let mcpSessSeq = 1;
  const mcpSessions = new Map<string, Uint8Array>();
  let nextSessionId = 1;
  const recordStdioEval = (env: any) => {
    evals += 1;
    if (env?.tier === 1) tier1Evals += 1;
    else tier0Evals += 1;
    if (env?.aotCacheHit) aotCacheHits += 1;
    totalFuel += env?.fuelUsed ?? 0;
  };
  const sessions = new Map<string, { snapshot: string; fuel: number; maxMem: number }>();
  const liveSessions = new Map<string, { bytes: Uint8Array; fuel: number; maxMem: number }>();

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: any;
    try {
      req = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({ ok: false, error: "Invalid JSON request", hint: "Send one JSON object per line." }) + "\n",
      );
      continue;
    }

    const id = req.id ?? null;
    const op = req.op ?? "eval";
    if (op === "ping") {
      process.stdout.write(
        JSON.stringify({
          id,
          ok: true,
          engine: "exocomp",
          version: VERSION,
          mode: eng.mode,
          cacheHit: eng.cacheHit,
          caps: "none",
        }) + "\n",
      );
    } else if (op === "eval") {
      const code = String(req.code ?? "");
      const fuel = Number(req.fuel ?? defaultFuel);
      const maxMem = Number(req.maxMem ?? defaultMaxMem);
      const t0 = performance.now();
      const env = eng.evalJs(code, fuel, maxMem);
      const dt = performance.now() - t0;
      recordStdioEval(env);
      process.stdout.write(
        JSON.stringify({ id, ok: env.status === "completed", envelope: env, elapsedMs: Number(dt.toFixed(3)) }) + "\n",
      );
    } else if (op === "eval_hybrid") {
      const code = String(req.code ?? "");
      const fuel = Number(req.fuel ?? defaultFuel);
      const maxMem = Number(req.maxMem ?? defaultMaxMem);
      const t0 = performance.now();
      const env = await evalHybrid(code, fuel, maxMem);
      const dt = performance.now() - t0;
      recordStdioEval(env);
      process.stdout.write(
        JSON.stringify({ id, ok: env.status === "completed", envelope: env, elapsedMs: Number(dt.toFixed(3)) }) + "\n",
      );
    } else if (op === "batch") {
      const scripts: string[] = Array.isArray(req.scripts) ? req.scripts.map((s: unknown) => String(s)) : [];
      const hybrid = Boolean(req.hybrid);
      const fuel = Number(req.fuel ?? defaultFuel);
      const maxMem = Number(req.maxMem ?? defaultMaxMem);
      const t0 = performance.now();
      const results: any[] = [];
      let allOk = true;
      for (const s of scripts) {
        const env = hybrid ? await evalHybrid(s, fuel, maxMem) : eng.evalJs(s, fuel, maxMem);
        recordStdioEval(env);
        if (env.status !== "completed") allOk = false;
        results.push(env);
      }
      const dt = performance.now() - t0;
      process.stdout.write(
        JSON.stringify({ id, ok: allOk, count: results.length, results, elapsedMs: Number(dt.toFixed(3)) }) + "\n",
      );
    } else if (op === "explain") {
      const code = String(req.code ?? "");
      const report = explainCode(eng, code);
      process.stdout.write(JSON.stringify({ id, ok: report.status === "completed", ...report }) + "\n");
    } else if (op === "profile") {
      const pCode = String(req.code ?? "");
      const pIters = Math.max(1, Math.min(50, Number(req.iters ?? 5)));
      const fuel = Number(req.fuel ?? defaultFuel);
      const maxMem = Number(req.maxMem ?? defaultMaxMem);
      const rep = explainCode(eng, pCode) as any;
      if (rep.status !== "completed") {
        process.stdout.write(JSON.stringify({ id, ok: false, ...rep }) + "\n");
      } else {
        const med = (xs: number[]) => {
          const s = [...xs].sort((a, b) => a - b);
          return s[Math.floor(s.length / 2)] ?? 0;
        };
        const tc0 = performance.now();
        const vmEnv = eng.evalJs(pCode, fuel, maxMem);
        const t0Cold = performance.now() - tc0;
        const t0s: number[] = [];
        if (vmEnv.status === "completed") {
          for (let k = 0; k < pIters; k++) {
            const s0 = performance.now();
            eng.evalJs(pCode, fuel, maxMem);
            t0s.push(performance.now() - s0);
          }
        }
        const t0Med = t0s.length > 0 ? med(t0s) : t0Cold;
        let tier1: any = { eligible: false, simd: false, wasmBytes: rep.wasmBytes ?? 0 };
        if (rep.hasMain) {
          const ac0 = performance.now();
          const aot = eng.aotCompileJs(pCode, "wasm");
          const { instance } = await WebAssembly.instantiate(Buffer.from(String(aot.wasmHex), "hex"));
          const compileMs = performance.now() - ac0;
          const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
          const val = mainFn();
          const reps = 20;
          const t1s: number[] = [];
          for (let k = 0; k < pIters; k++) {
            const s1 = performance.now();
            for (let r = 0; r < reps; r++) mainFn();
            t1s.push((performance.now() - s1) / reps);
          }
          const t1Med = med(t1s);
          tier1 = {
            eligible: true,
            simd: Boolean(rep.mainSimd),
            wasmBytes: Number(aot.wasmBytes ?? 0),
            compileMs: Number(compileMs.toFixed(3)),
            medianMs: Number(t1Med.toFixed(5)),
            speedupVsTier0: t1Med > 0 ? Number((t0Med / t1Med).toFixed(2)) : undefined,
            value: Object.is(val, -0) ? 0 : val,
          };
        }
        process.stdout.write(
          JSON.stringify({
            id,
            ok: vmEnv.status === "completed",
            status: vmEnv.status,
            engine: mode,
            caps: "none",
            iters: pIters,
            value: vmEnv.value,
            tools: rep.tools,
            bytecode: rep.bytecode,
            tier0: {
              coldMs: Number(t0Cold.toFixed(3)),
              medianMs: Number(t0Med.toFixed(3)),
              fuelUsed: vmEnv.fuelUsed ?? 0,
              memBytes: vmEnv.memBytes ?? 0,
            },
            tier1,
          }) + "\n",
        );
      }
    } else if (op === "dts") {
      const code = String(req.code ?? "");
      const chk = eng.checkJs(code);
      if (chk.status !== "completed") {
        process.stdout.write(JSON.stringify({ id, ok: false, envelope: chk }) + "\n");
      } else {
        const toolList: string[] = Array.isArray(chk.tools) ? chk.tools : [];
        process.stdout.write(JSON.stringify({ id, ok: true, tools: toolList, dts: renderToolsDts(toolList) }) + "\n");
      }
    } else if (op === "check") {
      const code = String(req.code ?? "");
      const env = eng.checkJs(code);
      process.stdout.write(
        JSON.stringify({
          id,
          ok: env.status === "completed",
          valid: env.status === "completed",
          tools: env.tools ?? [],
          envelope: env,
        }) + "\n",
      );
    } else if (op === "inspect") {
      const code = String(req.code ?? "");
      const info = eng.inspectJs(code);
      process.stdout.write(
        JSON.stringify({ id, ok: info.status === "completed", inspect: info }) + "\n",
      );
    } else if (op === "aot") {
      const code = String(req.code ?? "");
      const target: "wasm" | "llvm" = req.target === "llvm" ? "llvm" : "wasm";
      const out = eng.aotCompileJs(code, target);
      process.stdout.write(
        JSON.stringify({ id, ok: out.status === "completed", aot: out }) + "\n",
      );
    } else if (op === "spawn") {
      // Phase 3 Code Mode multi-turn session spawn (returns completed or suspended+calls+sessionId)
      const code = String(req.code ?? "");
      const fuel = Number(req.fuel ?? defaultFuel);
      const maxMem = Number(req.maxMem ?? defaultMaxMem);
      const env = eng.snapshotJs(code, "[]", fuel, maxMem);
      evals += 1;
      totalFuel += env.fuelUsed ?? 0;
      let sessionId: string | undefined;
      if (env.status === "suspended" && typeof env.snapshot === "string") {
        sessionId = `s${nextSessionId++}`;
        sessions.set(sessionId, { snapshot: env.snapshot, fuel, maxMem });
      }
      process.stdout.write(
        JSON.stringify({
          id,
          ok: env.status === "completed" || env.status === "suspended",
          sessionId,
          envelope: env,
        }) + "\n",
      );
    } else if (op === "resume") {
      const sid = String(req.sessionId ?? "");
      const sess = sessions.get(sid);
      if (!sess) {
        process.stdout.write(
          JSON.stringify({ id, ok: false, error: `Unknown session '${sid}'` }) + "\n",
        );
      } else {
        const resJson = JSON.stringify(req.results ?? []);
        const env = eng.resumeJs(sess.snapshot, resJson, sess.fuel, sess.maxMem);
        totalFuel += env.fuelUsed ?? 0;
        if (env.status === "suspended" && typeof env.snapshot === "string") {
          sess.snapshot = env.snapshot;
        } else {
          sessions.delete(sid);
        }
        process.stdout.write(
          JSON.stringify({
            id,
            ok: env.status === "completed" || env.status === "suspended",
            sessionId: sessions.has(sid) ? sid : undefined,
            envelope: env,
          }) + "\n",
        );
      }
    } else if (op === "snapshot") {
      const sid = String(req.sessionId ?? "");
      const sess = sessions.get(sid);
      if (!sess) {
        process.stdout.write(
          JSON.stringify({ id, ok: false, error: `Unknown session '${sid}'` }) + "\n",
        );
      } else {
        process.stdout.write(
          JSON.stringify({ id, ok: true, sessionId: sid, snapshot: sess.snapshot, bytes: sess.snapshot.length / 2 }) + "\n",
        );
      }
    } else if (op === "restore") {
      const snapHex = String(req.snapshot ?? "");
      const fuel = Number(req.fuel ?? defaultFuel);
      const maxMem = Number(req.maxMem ?? defaultMaxMem);
      const resJson = JSON.stringify(req.results ?? []);
      const env = eng.resumeJs(snapHex, resJson, fuel, maxMem);
      let sessionId: string | undefined;
      if (env.status === "suspended" && typeof env.snapshot === "string") {
        sessionId = `s${nextSessionId++}`;
        sessions.set(sessionId, { snapshot: env.snapshot, fuel, maxMem });
      }
      process.stdout.write(
        JSON.stringify({
          id,
          ok: env.status === "completed" || env.status === "suspended",
          sessionId,
          envelope: env,
        }) + "\n",
      );
    } else if (op === "session_create") {
      const sid = `rs${nextSessionId++}`;
      const sfuel = Number(req.fuel ?? defaultFuel);
      const smem = Number(req.maxMem ?? defaultMaxMem);
      const bytes = eng.sessionCreateJs(smem, JSON.stringify(req.metadata ?? null));
      liveSessions.set(sid, { bytes, fuel: sfuel, maxMem: smem });
      process.stdout.write(JSON.stringify({ id, ok: true, sessionId: sid, bytes: bytes.length }) + "\n");
    } else if (op === "session_eval") {
      const sid = String(req.sessionId ?? "");
      const ls = liveSessions.get(sid);
      if (!ls) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: `Unknown session '${sid}'` }) + "\n");
      } else {
        const resJson = req.results ? JSON.stringify(req.results) : "";
        const r = eng.sessionEvalJs(ls.bytes, String(req.code ?? ""), resJson, Number(req.fuel ?? ls.fuel), Number(req.maxMem ?? ls.maxMem));
        if (r.stateBytes) ls.bytes = r.stateBytes;
        recordStdioEval(r.envelope);
        process.stdout.write(JSON.stringify({ id, ok: r.envelope.status === "completed", sessionId: sid, envelope: r.envelope, bytes: ls.bytes.length }) + "\n");
      }
    } else if (op === "session_call") {
      const sid = String(req.sessionId ?? "");
      const ls = liveSessions.get(sid);
      if (!ls) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: `Unknown session '${sid}'` }) + "\n");
      } else {
        const argsJson = JSON.stringify(Array.isArray(req.args) ? req.args : []);
        const r = eng.sessionCallJs(ls.bytes, String(req.fnName ?? ""), argsJson, "", Number(req.fuel ?? ls.fuel), Number(req.maxMem ?? ls.maxMem));
        if (r.stateBytes) ls.bytes = r.stateBytes;
        recordStdioEval(r.envelope);
        process.stdout.write(JSON.stringify({ id, ok: r.envelope.status === "completed", sessionId: sid, envelope: r.envelope }) + "\n");
      }
    } else if (op === "session_fork") {
      const sid = String(req.sessionId ?? "");
      const ls = liveSessions.get(sid);
      if (!ls) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: `Unknown session '${sid}'` }) + "\n");
      } else {
        const newSid = `rs${nextSessionId++}`;
        liveSessions.set(newSid, { bytes: new Uint8Array(ls.bytes), fuel: ls.fuel, maxMem: ls.maxMem });
        process.stdout.write(JSON.stringify({ id, ok: true, sessionId: newSid, parentSessionId: sid, bytes: ls.bytes.length }) + "\n");
      }
    } else if (op === "session_save") {
      const sid = String(req.sessionId ?? "");
      const ls = liveSessions.get(sid);
      if (!ls) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: `Unknown session '${sid}'` }) + "\n");
      } else {
        process.stdout.write(JSON.stringify({ id, ok: true, sessionId: sid, snapshotBase64: Buffer.from(ls.bytes).toString("base64"), bytes: ls.bytes.length }) + "\n");
      }
    } else if (op === "session_restore") {
      const raw = new Uint8Array(Buffer.from(String(req.snapshotBase64 ?? ""), "base64"));
      const vr = eng.sessionVerifyJs(raw);
      if (vr.status !== "completed" || !vr.ok) {
        process.stdout.write(JSON.stringify({ id, ok: false, error: vr.message ?? "Invalid EXOC v2 snapshot" }) + "\n");
      } else {
        const sid = `rs${nextSessionId++}`;
        liveSessions.set(sid, { bytes: raw, fuel: Number(req.fuel ?? defaultFuel), maxMem: Number(req.maxMem ?? defaultMaxMem) });
        process.stdout.write(JSON.stringify({ id, ok: true, sessionId: sid, verify: vr }) + "\n");
      }
    } else if (op === "session_verify") {
      const raw = new Uint8Array(Buffer.from(String(req.snapshotBase64 ?? ""), "base64"));
      const vr = eng.sessionVerifyJs(raw);
      process.stdout.write(JSON.stringify({ id, ok: vr.status === "completed" && vr.ok === true, verify: vr }) + "\n");
    } else if (op === "session_close") {
      const sid = String(req.sessionId ?? "");
      process.stdout.write(JSON.stringify({ id, ok: liveSessions.delete(sid), sessionId: sid }) + "\n");
    } else if (op === "stats") {
      process.stdout.write(
        JSON.stringify({
          id,
          ok: true,
          evals,
          tier0Evals,
          tier1Evals,
          aotCacheHits,
          totalFuel,
          activeSessions: sessions.size,
          wasmBytes: eng.wasmBytes,
          uptimeMs: Number((performance.now() - tStart).toFixed(1)),
        }) + "\n",
      );
    } else if (op === "quit" || op === "dispose") {
      process.stdout.write(JSON.stringify({ id, ok: true, bye: true }) + "\n");
      break;
    } else {
      process.stdout.write(
        JSON.stringify({
          id,
          ok: false,
          error: `Unknown op '${op}'`,
          hint: "Supported ops: ping, eval, eval_hybrid, batch, check, dts, inspect, aot, spawn, resume, snapshot, restore, stats, quit",
        }) + "\n",
      );
    }
  }
  eng.close();
}

export function explainCode(eng: Awaited<ReturnType<typeof loadExocompEngine>>, code: string) {
  const hintForAotReason = (reason: string): string => {
    const r = reason.toLowerCase();
    if (r.includes("return") || r.includes("param") || r.includes("type")) {
      return "Add explicit ': number' or TypedArray ('Float64Array'|'Float32Array'|'Int32Array'|'Uint8Array') parameter and return annotations.";
    }
    if (r.includes("stmt") || r.includes("expr") || r.includes("body") || r.includes("unsupported")) {
      return "Keep hot numeric loops pure (numbers, TypedArrays, Math.*, arithmetic/branches); move string/object work to outer Tier 0 wrapper.";
    }
    return "Function safely runs on Tier 0 Register Bytecode VM (with 4-way PIC & superinstructions).";
  };

  const chk = eng.checkJs(code);
  if (chk.status !== "completed") return chk;
  const inspect = eng.inspectJs(code);
  const wasmAot = eng.aotCompileJs(code, "wasm");
  const llvmAot = eng.aotCompileJs(code, "llvm");
  const exported: Array<{ name: string; params: number; locals: number; usesMemory?: boolean; simd?: boolean }> =
    Array.isArray(wasmAot.exported) ? wasmAot.exported : [];
  const skipped: Array<{ name: string; reason: string; hint: string }> = (
    Array.isArray(wasmAot.skipped) ? wasmAot.skipped : []
  ).map((s: any) => ({
    name: String(s.name ?? ""),
    reason: String(s.reason ?? ""),
    hint: hintForAotReason(String(s.reason ?? "")),
  }));
  return {
    status: "completed" as const,
    engine: eng.mode,
    caps: "none" as const,
    tools: Array.isArray(chk.tools) ? chk.tools : [],
    hasMain: Boolean(wasmAot.hasMain),
    hasMainTier1: Boolean(wasmAot.hasMain),
    mainSimd: Boolean(wasmAot.mainSimd),
    usesMemory: Boolean(wasmAot.usesMemory),
    llvmHasMain: Boolean(llvmAot.hasMain),
    wasmBytes: wasmAot.wasmBytes ?? 0,
    llvmIrBytes: typeof llvmAot.llvmIr === "string" ? Buffer.byteLength(llvmAot.llvmIr) : 0,
    bytecode: {
      fnCount: inspect.fnCount ?? 0,
      codeCount: inspect.codeCount ?? 0,
      icCount: inspect.icCount ?? 0,
      typeAnnotations: inspect.typeAnnotations ?? 0,
    },
    tier1Functions: exported,
    tier0Fallbacks: skipped,
  };
}

export function renderToolsDts(tools: string[]): string {
  const root: Record<string, any> = {};
  for (const path of tools) {
    const segs = path.split(".").filter(Boolean);
    let node = root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      if (i === segs.length - 1) {
        node[seg] = "__FN__";
      } else {
        if (!node[seg] || node[seg] === "__FN__") node[seg] = {};
        node = node[seg];
      }
    }
  }
  const renderTree = (obj: Record<string, any>, indent: string): string =>
    Object.keys(obj)
      .sort()
      .map((k) => {
        const v = obj[k];
        if (v === "__FN__") return `${indent}readonly ${k}: (...args: any[]) => Promise<any>;`;
        return `${indent}readonly ${k}: {\n${renderTree(v, indent + "  ")}\n${indent}};`;
      })
      .join("\n");
  const body = renderTree(root, "  ");
  return (
    `// Auto-generated by Exocomp v${VERSION} (SPEC Section 5.2 static tool manifest, caps: none)\n` +
    `declare const tools: {\n${body ? body + "\n" : ""}};\n`
  );
}

function createHybridEvaluator(eng: Awaited<ReturnType<typeof loadExocompEngine>>) {
  type Entry =
    | { kind: "tier1"; mainFn: () => number; aotBytes: number }
    | { kind: "rejected"; envelope: any }
    | { kind: "tier0" };
  const cache = new Map<string, Entry>();
  const put = (k: string, e: Entry) => {
    if (cache.size >= 64) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(k, e);
  };
  const norm = (raw: number) =>
    Number.isNaN(raw)
      ? { __exo: "NaN" }
      : raw === Infinity
        ? { __exo: "Infinity" }
        : raw === -Infinity
          ? { __exo: "-Infinity" }
          : Object.is(raw, -0)
            ? 0
            : raw;

  return async (code: string, fuel: number, maxMem: number) => {
    const hit = cache.get(code);
    if (hit) {
      if (hit.kind === "tier1") {
        return { status: "completed", value: norm(hit.mainFn()), fuelUsed: 0, memBytes: 0, tier: 1, aotBytes: hit.aotBytes, aotCacheHit: true };
      }
      if (hit.kind === "rejected") return { ...hit.envelope, tier: 0, aotCacheHit: true };
      return { ...eng.evalJs(code, fuel, maxMem), tier: 0, aotCacheHit: true };
    }
    const aot = eng.aotCompileJs(code, "wasm");
    if (aot.status === "rejected") {
      put(code, { kind: "rejected", envelope: aot });
      return { ...aot, tier: 0, aotCacheHit: false };
    }
    if (aot.status === "completed" && aot.hasMain && typeof aot.wasmHex === "string") {
      const bytes = new Uint8Array(Buffer.from(aot.wasmHex, "hex"));
      const { instance } = await WebAssembly.instantiate(bytes);
      const mainFn = (instance.exports as Record<string, unknown>).__exo_main as (() => number) | undefined;
      if (typeof mainFn === "function") {
        put(code, { kind: "tier1", mainFn, aotBytes: bytes.length });
        return { status: "completed", value: norm(mainFn()), fuelUsed: 0, memBytes: 0, tier: 1, aotBytes: bytes.length, aotCacheHit: false };
      }
    }
    put(code, { kind: "tier0" });
    return { ...eng.evalJs(code, fuel, maxMem), tier: 0, aotCacheHit: false };
  };
}

/** Model Context Protocol (MCP) JSON-RPC 2.0 stdio server exposing zero-capability Exocomp Code Mode tools. */
async function runMcpServer(mode: "fast" | "safe", defaultFuel: number, defaultMaxMem: number) {
  const eng = await loadExocompEngine(mode);
  const evalHybrid = createHybridEvaluator(eng);
  let totalEvals = 0;
  let tier0Evals = 0;
  let tier1Evals = 0;
  let aotCacheHits = 0;
  let totalFuel = 0;
  let mcpSessSeq = 1;
  const mcpSessions = new Map<string, Uint8Array>();
  const recordEval = (res: any) => {
    totalEvals += 1;
    if (res?.tier === 1) tier1Evals += 1;
    else tier0Evals += 1;
    if (res?.aotCacheHit) aotCacheHits += 1;
    totalFuel += Number(res?.fuelUsed ?? 0);
  };
  const tools = [
    {
      name: "exocomp_eval",
      description: "Execute strict TypeScript or JavaScript inside a zero-capability (caps: none) Exocomp sandbox with deterministic fuel & memory limits.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "Strict TypeScript or JavaScript source code to execute (return a value)." },
          fuel: { type: "integer", description: "Deterministic fuel budget (default 100000)." },
          maxMem: { type: "integer", description: "Hard isolate memory cap in bytes (default 4194304)." },
        },
        required: ["code"],
      },
    },
    {
      name: "exocomp_eval_hybrid",
      description: "Execute strict TypeScript with automatic Phase 5 Tier 1 WASM AOT acceleration (with content-addressed cache) and sound Tier 0 VM fallback.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "Strict TypeScript or JavaScript source code to execute (return a value)." },
          fuel: { type: "integer", description: "Deterministic Tier 0 fuel budget (default 100000)." },
          maxMem: { type: "integer", description: "Hard Tier 0 isolate memory cap in bytes (default 4194304)." },
        },
        required: ["code"],
      },
    },
    {
      name: "exocomp_check",
      description: "Statically validate TypeScript/JavaScript syntax, security invariants (blocks eval/Function/with/__proto__), bytecode verifier, and SPEC 5.2 static tool manifest.",
      inputSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
    {
      name: "exocomp_dts",
      description: "Generate TypeScript ambient `declare const tools` declarations from an agent script's SPEC 5.2 static tool manifest.",
      inputSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
    {
      name: "exocomp_trace",
      description: "Run code and return unified bytecode stats, Type Sidecar annotations, fuel/memory usage, and Phase 5 Tier 1 AOT eligibility advisor.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string" },
          fuel: { type: "integer" },
          maxMem: { type: "integer" },
        },
        required: ["code"],
      },
    },
    {
      name: "exocomp_aot",
      description: "Phase 5 TypeScript-guided AOT compile numeric Type Sidecar functions directly into standalone WebAssembly 1.0 (.wasm hex) or verified LLVM IR (.ll).",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string" },
          target: { type: "string", enum: ["wasm", "llvm"] },
        },
        required: ["code"],
      },
    },
    {
      name: "exocomp_snapshot",
      description: "Execute an async Code Mode agent script to tool suspension and emit a SHA-256 tamper-protected SPEC 12 EXOC binary snapshot.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string" },
          results: { type: "array", description: "Optional initial host tool result envelopes." },
          fuel: { type: "integer" },
          maxMem: { type: "integer" },
        },
        required: ["code"],
      },
    },
    {
      name: "exocomp_resume",
      description: "Verify SHA-256 integrity and resume a suspended SPEC 12 EXOC hex snapshot with host tool results.",
      inputSchema: {
        type: "object",
        properties: {
          snapshot: { type: "string", description: "Hex-encoded EXOC snapshot from exocomp_snapshot." },
          results: { type: "array", description: "Array of host tool results [{ id, ok, value|error }]." },
          fuel: { type: "integer" },
          maxMem: { type: "integer" },
        },
        required: ["snapshot"],
      },
    },
    {
      name: "exocomp_batch",
      description: "Execute multiple TypeScript/JavaScript scripts sequentially in one MCP roundtrip (with optional hybrid Tier 1 WASM AOT).",
      inputSchema: {
        type: "object",
        properties: {
          scripts: { type: "array", items: { type: "string" }, description: "Array of TypeScript/JavaScript scripts to execute." },
          hybrid: { type: "boolean", description: "If true, use Tier 1 WASM AOT + cached Tier 0 fallback." },
          fuel: { type: "integer" },
          maxMem: { type: "integer" },
        },
        required: ["scripts"],
      },
    },
    {
      name: "exocomp_explain",
      description: "Analyze TypeScript code for Tier 1 WASM AOT & 128-bit SIMD eligibility vs Tier 0 VM fallback with actionable optimization hints and SPEC 5.2 static tool manifest.",
      inputSchema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
    {
      name: "exocomp_stats",
      description: "Return live Exocomp MCP session telemetry (total/Tier 0/Tier 1 eval counts, AOT cache hits, cumulative fuel, engine mode).",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "exocomp_profile",
      description: "Profile a TypeScript/JavaScript snippet across Tier 0 Bytecode VM (fuel, memory, latency) and Tier 1 WASM AOT + 128-bit SIMD (compile time, wasm size, speedup).",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string" },
          iters: { type: "number" },
          fuel: { type: "number" },
          maxMem: { type: "number" },
        },
        required: ["code"],
      },
    },
    {
      name: "exocomp_session_create",
      description: "Create a persistent stateful Code Mode REPL session backed by SHA-256 EXOC v2 binary snapshots.",
      inputSchema: {
        type: "object",
        properties: { maxMem: { type: "number" }, metadata: {} },
      },
    },
    {
      name: "exocomp_session_eval",
      description: "Evaluate TypeScript/JavaScript inside a persistent REPL session (variables, functions, closures, classes persist across turns with zero replay).",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          code: { type: "string" },
          fuel: { type: "number" },
          maxMem: { type: "number" },
        },
        required: ["sessionId", "code"],
      },
    },
    {
      name: "exocomp_session_fork",
      description: "Instantly fork a live REPL session into an independent copy-on-fork branch in O(1).",
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
      },
    },
    {
      name: "exocomp_session_snapshot",
      description: "Export or verify a signed EXOC v2 binary snapshot (base64) for a live REPL session.",
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string" }, restoreBase64: { type: "string" } },
      },
    },
  ];

  const resources = [
    {
      uri: "exocomp://capabilities",
      name: "Exocomp Sandbox Capabilities",
      description: "Zero-capability security posture, native TypeScript profile, AOT/SIMD targets, and MCP tool manifest.",
      mimeType: "application/json",
    },
    {
      uri: "exocomp://stats",
      name: "Exocomp Live Session Telemetry",
      description: "Live Tier 0 / Tier 1 eval counts, AOT cache hits, cumulative fuel, and engine mode.",
      mimeType: "application/json",
    },
  ];

  const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    const id = msg.id;
    const method = String(msg.method ?? "");
    if (method === "notifications/initialized") continue;
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "exocomp", version: VERSION },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools } });
    } else if (method === "resources/list") {
      send({ jsonrpc: "2.0", id, result: { resources } });
    } else if (method === "resources/read") {
      const uri = String(msg.params?.uri ?? "");
      if (uri === "exocomp://capabilities") {
        const capsPayload = {
          name: "exocomp",
          version: VERSION,
          engine: mode,
          caps: "none",
          defaultFuel,
          defaultMaxMem,
          aotTargets: ["wasm", "llvm"],
          security: {
            evalDisabled: true,
            newFunctionDisabled: true,
            withDisabled: true,
            protoMutationDisabled: true,
            frozenRomIntrinsics: true,
            mandatoryBytecodeVerifier: true,
            linearTimeNfaRegex: true,
            tamperEvidentSnapshots: "EXOC-SHA256",
          },
          simdTypedArrays: ["Float64Array", "Float32Array", "Int32Array", "Uint8Array"],
          tools: tools.map((t) => t.name),
        };
        send({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(capsPayload) }],
          },
        });
      } else if (uri === "exocomp://stats") {
        const statsPayload = {
          status: "completed",
          engine: mode,
          caps: "none",
          totalEvals,
          tier0Evals,
          tier1Evals,
          aotCacheHits,
          totalFuel,
        };
        send({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(statsPayload) }],
          },
        });
      } else {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown resource URI '${uri}'` } });
      }
    } else if (method === "tools/call") {
      const name = String(msg.params?.name ?? "");
      const a = msg.params?.arguments ?? {};
      const code = String(a.code ?? "");
      const fuel = Number(a.fuel ?? defaultFuel);
      const maxMem = Number(a.maxMem ?? defaultMaxMem);
      let payload: any;
      let isError = false;
      if (name === "exocomp_eval") {
        payload = eng.evalJs(code, fuel, maxMem);
        recordEval(payload);
        isError = payload.status !== "completed";
      } else if (name === "exocomp_eval_hybrid") {
        payload = await evalHybrid(code, fuel, maxMem);
        recordEval(payload);
        isError = payload.status !== "completed";
      } else if (name === "exocomp_check") {
        payload = eng.checkJs(code);
        isError = payload.status !== "completed";
      } else if (name === "exocomp_dts") {
        const chk = eng.checkJs(code);
        if (chk.status !== "completed") {
          payload = chk;
          isError = true;
        } else {
          const toolList: string[] = Array.isArray(chk.tools) ? chk.tools : [];
          payload = { status: "completed", tools: toolList, dts: renderToolsDts(toolList) };
        }
      } else if (name === "exocomp_trace") {
        const inspect = eng.inspectJs(code);
        const aot = eng.aotCompileJs(code, "wasm");
        const execution = eng.evalJs(code, fuel, maxMem);
        payload = { inspect, aotEligible: (aot.exported ?? []).map((e: any) => e.name), execution };
        isError = execution.status !== "completed";
      } else if (name === "exocomp_aot") {
        const target: "wasm" | "llvm" = a.target === "llvm" ? "llvm" : "wasm";
        payload = eng.aotCompileJs(code, target);
        isError = payload.status !== "completed";
      } else if (name === "exocomp_snapshot") {
        const resJson = typeof a.results === "string" ? a.results : JSON.stringify(a.results ?? []);
        payload = eng.snapshotJs(code, resJson, fuel, maxMem);
        isError = payload.status !== "completed" && payload.status !== "suspended";
      } else if (name === "exocomp_resume") {
        const resJson = typeof a.results === "string" ? a.results : JSON.stringify(a.results ?? []);
        payload = eng.resumeJs(String(a.snapshot ?? ""), resJson, fuel, maxMem);
        isError = payload.status !== "completed" && payload.status !== "suspended";
      } else if (name === "exocomp_batch") {
        const scripts = Array.isArray(a.scripts) ? a.scripts.map((s: unknown) => String(s)) : [];
        const hybrid = Boolean(a.hybrid);
        const results: any[] = [];
        for (const s of scripts) {
          const item = hybrid ? await evalHybrid(s, fuel, maxMem) : eng.evalJs(s, fuel, maxMem);
          recordEval(item);
          results.push(item);
        }
        payload = { status: "completed", results };
        isError = false;
      } else if (name === "exocomp_explain") {
        payload = explainCode(eng, code);
        isError = payload.status !== "completed";
      } else if (name === "exocomp_stats") {
        payload = { status: "completed", engine: mode, caps: "none", totalEvals, tier0Evals, tier1Evals, aotCacheHits, totalFuel };
        isError = false;
      } else if (name === "exocomp_profile") {
        const pIters = Math.max(1, Math.min(50, Number(a.iters ?? 5)));
        const rep = explainCode(eng, code) as any;
        if (rep.status !== "completed") {
          payload = rep;
          isError = true;
        } else {
          const med = (xs: number[]) => {
            const s = [...xs].sort((a, b) => a - b);
            return s[Math.floor(s.length / 2)] ?? 0;
          };
          const tc0 = performance.now();
          const vmEnv = eng.evalJs(code, fuel, maxMem);
          const t0Cold = performance.now() - tc0;
          const t0s: number[] = [];
          if (vmEnv.status === "completed") {
            for (let k = 0; k < pIters; k++) {
              const s0 = performance.now();
              eng.evalJs(code, fuel, maxMem);
              t0s.push(performance.now() - s0);
            }
          }
          const t0Med = t0s.length > 0 ? med(t0s) : t0Cold;
          let tier1: any = { eligible: false, simd: false, wasmBytes: rep.wasmBytes ?? 0 };
          if (rep.hasMain) {
            const ac0 = performance.now();
            const aot = eng.aotCompileJs(code, "wasm");
            const { instance } = await WebAssembly.instantiate(Buffer.from(String(aot.wasmHex), "hex"));
            const compileMs = performance.now() - ac0;
            const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
            const val = mainFn();
            const reps = 20;
            const t1s: number[] = [];
            for (let k = 0; k < pIters; k++) {
              const s1 = performance.now();
              for (let r = 0; r < reps; r++) mainFn();
              t1s.push((performance.now() - s1) / reps);
            }
            const t1Med = med(t1s);
            tier1 = {
              eligible: true,
              simd: Boolean(rep.mainSimd),
              wasmBytes: Number(aot.wasmBytes ?? 0),
              compileMs: Number(compileMs.toFixed(3)),
              medianMs: Number(t1Med.toFixed(5)),
              speedupVsTier0: t1Med > 0 ? Number((t0Med / t1Med).toFixed(2)) : undefined,
              value: Object.is(val, -0) ? 0 : val,
            };
          }
          payload = {
            status: vmEnv.status,
            engine: mode,
            caps: "none",
            iters: pIters,
            value: vmEnv.value,
            tools: rep.tools,
            bytecode: rep.bytecode,
            tier0: {
              coldMs: Number(t0Cold.toFixed(3)),
              medianMs: Number(t0Med.toFixed(3)),
              fuelUsed: vmEnv.fuelUsed ?? 0,
              memBytes: vmEnv.memBytes ?? 0,
            },
            tier1,
          };
          isError = vmEnv.status !== "completed";
        }
      } else if (name === "exocomp_session_create") {
        const sid = `ms${mcpSessSeq++}`;
        const bytes = eng.sessionCreateJs(maxMem, JSON.stringify(a.metadata ?? null));
        mcpSessions.set(sid, bytes);
        payload = { status: "completed", sessionId: sid, bytes: bytes.length, version: 2 };
        isError = false;
      } else if (name === "exocomp_session_eval") {
        const sid = String(a.sessionId ?? "");
        const prev = mcpSessions.get(sid);
        if (!prev) {
          payload = { status: "rejected", kind: "SessionError", message: `Unknown session '${sid}'` };
          isError = true;
        } else {
          const r = eng.sessionEvalJs(prev, code, "", fuel, maxMem);
          if (r.stateBytes) mcpSessions.set(sid, r.stateBytes);
          recordEval(r.envelope);
          payload = { ...r.envelope, sessionId: sid, bytes: (r.stateBytes ?? prev).length };
          isError = r.envelope.status !== "completed";
        }
      } else if (name === "exocomp_session_fork") {
        const sid = String(a.sessionId ?? "");
        const prev = mcpSessions.get(sid);
        if (!prev) {
          payload = { status: "rejected", kind: "SessionError", message: `Unknown session '${sid}'` };
          isError = true;
        } else {
          const newSid = `ms${mcpSessSeq++}`;
          mcpSessions.set(newSid, new Uint8Array(prev));
          payload = { status: "completed", sessionId: newSid, parentSessionId: sid, bytes: prev.length };
          isError = false;
        }
      } else if (name === "exocomp_session_snapshot") {
        if (typeof a.restoreBase64 === "string" && a.restoreBase64.length > 0) {
          const raw = new Uint8Array(Buffer.from(a.restoreBase64, "base64"));
          const vr = eng.sessionVerifyJs(raw);
          if (vr.status === "completed" && vr.ok) {
            const sid = `ms${mcpSessSeq++}`;
            mcpSessions.set(sid, raw);
            payload = { status: "completed", sessionId: sid, verify: vr };
            isError = false;
          } else {
            payload = vr;
            isError = true;
          }
        } else {
          const sid = String(a.sessionId ?? "");
          const prev = mcpSessions.get(sid);
          if (!prev) {
            payload = { status: "rejected", kind: "SessionError", message: `Unknown session '${sid}'` };
            isError = true;
          } else {
            payload = {
              status: "completed",
              sessionId: sid,
              snapshotBase64: Buffer.from(prev).toString("base64"),
              verify: eng.sessionVerifyJs(prev),
            };
            isError = false;
          }
        }
      } else {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool '${name}'` } });
        continue;
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          isError,
        },
      });
    } else if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }
  eng.close();
}

// Direct CLI execution
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  if (args.includes("--version") || args.includes("-v")) {
    if (args.includes("--json")) {
      console.log(
        JSON.stringify({
          name: "exocomp",
          version: VERSION,
          caps: "none",
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          engines: ["fast", "safe"],
          aotTargets: ["wasm", "llvm"],
          features: [
            "native-typescript",
            "zero-capability",
            "bytecode-verifier",
            "nfa-regex",
            "exoc-snapshots",
            "wasm-128bit-simd-aot",
            "llvm-ir-aot",
            "stdio-ndjson",
            "mcp-jsonrpc",
          ],
        }),
      );
    } else {
      console.log(`exocomp ${VERSION}`);
    }
    process.exit(0);
  }

  const fuel = parseFlagNum(args, "--fuel", 100_000);
  const maxMem = parseFlagNum(args, "--max-mem", 4 * 1024 * 1024);
  const jsonOut = args.includes("--json");
  const engIdx = args.indexOf("--engine");
  const mode: "fast" | "safe" = engIdx >= 0 && args[engIdx + 1] === "safe" ? "safe" : "fast";

  if (args.includes("--stdio")) {
    await runStdioServer(mode, fuel, maxMem);
    process.exit(0);
  }
  if (args.includes("--mcp")) {
    await runMcpServer(mode, fuel, maxMem);
    process.exit(0);
  }

  const useAot = args.includes("--aot");
  const evalMaybeAot = async (eng: Awaited<ReturnType<typeof loadExocompEngine>>, code: string) => {
    if (useAot) {
      const aot = eng.aotCompileJs(code, "wasm");
      if (aot.status === "rejected") return { ...aot, tier: 0 };
      if (aot.status === "completed" && aot.hasMain && typeof aot.wasmHex === "string") {
        const bytes = new Uint8Array(Buffer.from(aot.wasmHex, "hex"));
        const { instance } = await WebAssembly.instantiate(bytes);
        const mainFn = (instance.exports as Record<string, unknown>).__exo_main as (() => number) | undefined;
        if (typeof mainFn === "function") {
          const raw = mainFn();
          const value = Number.isNaN(raw)
            ? { __exo: "NaN" }
            : raw === Infinity
              ? { __exo: "Infinity" }
              : raw === -Infinity
                ? { __exo: "-Infinity" }
                : Object.is(raw, -0)
                  ? 0
                  : raw;
          return { status: "completed" as const, value, fuelUsed: 0, memBytes: 0, tier: 1, aotBytes: bytes.length };
        }
      }
      return { ...eng.evalJs(code, fuel, maxMem), tier: 0 };
    }
    return eng.evalJs(code, fuel, maxMem);
  };

  const cmd = args[0];
  if (cmd === "eval") {
    const code = args[1];
    if (code == null) {
      console.error("Error: missing code argument. Usage: exocomp eval '<code>'");
      process.exit(2);
    }
    const eng = await loadExocompEngine(mode);
    const t0 = performance.now();
    const env = await evalMaybeAot(eng, code);
    const dt = performance.now() - t0;
    eng.close();
    console.log(jsonOut ? JSON.stringify(env) : formatHuman(env, dt));
    process.exit(env.status === "completed" ? 0 : 1);
  } else if (cmd === "run") {
    const file = args[1];
    if (!file) {
      console.error("Error: missing file path. Usage: exocomp run <file.ts>");
      process.exit(2);
    }
    const code = readFileSync(resolve(file), "utf8");
    const eng = await loadExocompEngine(mode);
    const t0 = performance.now();
    const env = await evalMaybeAot(eng, code);
    const dt = performance.now() - t0;
    eng.close();
    console.log(jsonOut ? JSON.stringify(env) : formatHuman(env, dt));
    process.exit(env.status === "completed" ? 0 : 1);
  } else if (cmd === "check") {
    const file = args[1];
    if (!file) {
      console.error("Error: missing file or directory path. Usage: exocomp check <file.ts|dir> [--json]");
      process.exit(2);
    }
    const absTarget = resolve(file);
    const st = statSync(absTarget);
    const eng = await loadExocompEngine(mode);
    if (st.isDirectory()) {
      const files = readdirSync(absTarget)
        .filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
        .sort()
        .map((f) => join(absTarget, f));
      const allTools = new Set<string>();
      const results: Array<{ file: string; ok: boolean; status: string; tools: string[]; kind?: string; message?: string; hint?: string }> = [];
      let passed = 0;
      for (const f of files) {
        const env = eng.checkJs(readFileSync(f, "utf8"));
        const ok = env.status === "completed";
        if (ok) passed += 1;
        const tools = Array.isArray(env.tools) ? env.tools : [];
        for (const t of tools) allTools.add(t);
        results.push({
          file: f,
          ok,
          status: env.status,
          tools,
          ...(ok ? {} : { kind: env.kind, message: env.message, hint: env.hint }),
        });
      }
      eng.close();
      const mergedTools = Array.from(allTools).sort();
      const report = {
        status: passed === files.length ? "completed" : "rejected",
        ok: passed === files.length,
        passed,
        failed: files.length - passed,
        total: files.length,
        tools: mergedTools,
        results,
      };
      if (jsonOut) {
        console.log(JSON.stringify(report));
      } else {
        for (const r of results) {
          console.log(
            r.ok
              ? `OK ${r.file} (tools: [${r.tools.join(", ") || "none"}])`
              : `FAIL ${r.file} [${r.kind ?? r.status}]: ${r.message ?? ""}`,
          );
        }
        console.log(`\nEXOCOMP CHECK: ${passed}/${files.length} verified · manifest=[${mergedTools.join(", ") || "none"}]`);
      }
      process.exit(report.ok ? 0 : 1);
    }
    const code = readFileSync(absTarget, "utf8");
    const env = eng.checkJs(code);
    eng.close();
    if (jsonOut) {
      console.log(JSON.stringify(env));
    } else if (env.status === "completed") {
      const toolsStr = env.tools && env.tools.length > 0 ? env.tools.join(", ") : "none";
      console.log(`OK ${file} (verified · fns: ${env.fnCount ?? 0} · insts: ${env.codeCount ?? 0} · tools: [${toolsStr}])`);
    } else {
      console.log(formatHuman(env, 0));
    }
    process.exit(env.status === "completed" ? 0 : 1);
  } else if (cmd === "inspect") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1]
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp inspect <file.ts|-e 'code'>");
      process.exit(2);
    }
    const eng = await loadExocompEngine(mode);
    const info = eng.inspectJs(code);
    eng.close();
    if (jsonOut) {
      console.log(JSON.stringify(info));
    } else if (info.status === "completed") {
      const toolsStr = info.tools && info.tools.length > 0 ? info.tools.join(", ") : "none";
      console.log(
        `EXOCOMP INSPECT · verified · fns=${info.fnCount} · insts=${info.codeCount} · consts=${info.constCount} · pics=${info.icCount} · tsTypes=${info.typeAnnotations} · tools=[${toolsStr}]`,
      );
      for (const fn of info.functions ?? []) {
        const flags = [fn.isAsync && "async", fn.isGen && "gen", fn.isArrow && "arrow", fn.hasCaptured && "captures"]
          .filter(Boolean)
          .join(",");
        console.log(
          `  fn#${fn.id} (params=${fn.params}, regs=${fn.regs}, upvals=${fn.upvals}, len=${fn.codeLen}${flags ? `, ${flags}` : ""})`,
        );
        for (const op of fn.ops ?? []) {
          console.log(`    ${op}`);
        }
      }
    } else {
      console.log(formatHuman(info, 0));
    }
    process.exit(info.status === "completed" ? 0 : 1);
  } else if (cmd === "bench") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1]
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp bench <file.ts|-e 'code'> [--iters N]");
      process.exit(2);
    }
    const iters = parseFlagNum(args, "--iters", 20);
    const compareV8 = args.includes("--compare-v8");
    const eng = await loadExocompEngine(mode);
    const warm = eng.evalJs(code, fuel, maxMem);
    if (warm.status !== "completed") {
      eng.close();
      console.log(jsonOut ? JSON.stringify(warm) : formatHuman(warm, 0));
      process.exit(1);
    }
    const samples: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      eng.evalJs(code, fuel, maxMem);
      samples.push(performance.now() - t0);
    }

    let v8Report: { minMs: number; p50Ms: number; meanMs: number; parity: boolean } | undefined;
    let tier1Report:
      | { minMs: number; p50Ms: number; meanMs: number; wasmBytes: number; speedupVsTier0: number; speedupVsV8?: number }
      | undefined;

    if (compareV8) {
      try {
        const bodyOnly = stripTypeScriptTypes(`function __exo_v8() {\n${code}\n}`, { mode: "transform" });
        const v8Fn = new Function(`"use strict";\n${bodyOnly}\nreturn __exo_v8;`)() as () => unknown;
        let v8Val: unknown;
        for (let w = 0; w < 3; w++) v8Val = v8Fn();
        const v8Norm = v8Val === undefined ? { __exo: "undefined" } : JSON.parse(JSON.stringify(v8Val));
        const v8Samples: number[] = [];
        const v8Reps = Math.max(iters * 20, 100);
        for (let i = 0; i < iters; i++) {
          const t0 = performance.now();
          for (let r = 0; r < v8Reps; r++) v8Fn();
          v8Samples.push((performance.now() - t0) / v8Reps);
        }
        v8Samples.sort((a, b) => a - b);
        const v8Mean = v8Samples.reduce((s, x) => s + x, 0) / v8Samples.length;
        v8Report = {
          minMs: Number(v8Samples[0].toFixed(6)),
          p50Ms: Number(v8Samples[Math.floor(v8Samples.length * 0.5)].toFixed(6)),
          meanMs: Number(v8Mean.toFixed(6)),
          parity: JSON.stringify(v8Norm) === JSON.stringify(warm.value),
        };
      } catch {
        v8Report = undefined;
      }

      const aotRes = eng.aotCompileJs(code, "wasm");
      if (aotRes.status === "completed" && aotRes.hasMain && typeof aotRes.wasmHex === "string") {
        const wasmBuf = Buffer.from(aotRes.wasmHex, "hex");
        const { instance } = await WebAssembly.instantiate(wasmBuf);
        const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
        for (let w = 0; w < 5; w++) mainFn();
        const t1Samples: number[] = [];
        const t1Reps = Math.max(iters * 20, 100);
        for (let i = 0; i < iters; i++) {
          const t0 = performance.now();
          for (let r = 0; r < t1Reps; r++) mainFn();
          t1Samples.push((performance.now() - t0) / t1Reps);
        }
        t1Samples.sort((a, b) => a - b);
        const t1Mean = t1Samples.reduce((s, x) => s + x, 0) / t1Samples.length;
        const t1P50 = t1Samples[Math.floor(t1Samples.length * 0.5)];
        const sortedT0 = [...samples].sort((a, b) => a - b);
        const t0P50 = sortedT0[Math.floor(sortedT0.length * 0.5)];
        tier1Report = {
          minMs: Number(t1Samples[0].toFixed(6)),
          p50Ms: Number(t1P50.toFixed(6)),
          meanMs: Number(t1Mean.toFixed(6)),
          wasmBytes: Number(aotRes.wasmBytes ?? wasmBuf.length),
          speedupVsTier0: Number((t0P50 / Math.max(t1P50, 0.000001)).toFixed(1)),
          ...(v8Report ? { speedupVsV8: Number((v8Report.p50Ms / Math.max(t1P50, 0.000001)).toFixed(2)) } : {}),
        };
      }
    }

    eng.close();
    const sorted = [...samples].sort((a, b) => a - b);
    const meanMs = samples.reduce((s, x) => s + x, 0) / samples.length;
    const minMs = sorted[0];
    const p50Ms = sorted[Math.floor(sorted.length * 0.5)];
    const p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    const report = {
      status: "completed",
      engine: mode,
      iters,
      minMs: Number(minMs.toFixed(3)),
      p50Ms: Number(p50Ms.toFixed(3)),
      p95Ms: Number(p95Ms.toFixed(3)),
      meanMs: Number(meanMs.toFixed(3)),
      opsPerSec: Number((1000 / Math.max(meanMs, 0.0001)).toFixed(1)),
      fuelUsed: warm.fuelUsed ?? 0,
      memBytes: warm.memBytes ?? 0,
      value: warm.value,
      ...(v8Report ? { v8: v8Report } : {}),
      ...(tier1Report ? { tier1: tier1Report } : {}),
    };
    if (jsonOut) {
      console.log(JSON.stringify(report));
    } else {
      console.log(
        `BENCH (${mode}, n=${iters}) · min=${report.minMs}ms · p50=${report.p50Ms}ms · p95=${report.p95Ms}ms · mean=${report.meanMs}ms · ${report.opsPerSec} ops/s · ${report.fuelUsed} fuel · ${report.memBytes}B`,
      );
      if (v8Report) {
        console.log(
          `  V8 JIT   · min=${v8Report.minMs}ms · p50=${v8Report.p50Ms}ms · mean=${v8Report.meanMs}ms · parity=${v8Report.parity ? "OK" : "DIFF"}`,
        );
      }
      if (tier1Report) {
        const vsV8 = tier1Report.speedupVsV8 != null ? ` · ${tier1Report.speedupVsV8}x vs V8` : "";
        console.log(
          `  Tier1 AOT · min=${tier1Report.minMs}ms · p50=${tier1Report.p50Ms}ms · ${tier1Report.wasmBytes}B .wasm · ${tier1Report.speedupVsTier0}x vs Tier0${vsV8}`,
        );
      }
    }
    process.exit(0);
  } else if (cmd === "aot") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp aot <file.ts|-e 'code'> [--target wasm|jit|aot] [--run] [--bench] [--out path]");
      process.exit(2);
    }
    const tgtIdx = args.indexOf("--target");
    const rawTarget = tgtIdx >= 0 ? args[tgtIdx + 1] : "wasm";
    const strictMath = args.includes("--strict-math");
    const target: "wasm" | "llvm" | "tpde" | "jit" | "exoj" =
      rawTarget === "llvm" || rawTarget === "aot"
        ? "llvm"
        : rawTarget === "exoj" || rawTarget.startsWith("exoj-")
          ? "exoj"
          : rawTarget === "jit"
            ? "jit"
            : rawTarget === "tpde"
              ? "tpde"
              : "wasm";
    const displayTarget = rawTarget === "aot" ? "aot" : target;
    const outIdx = args.indexOf("--out");
    const outPath = outIdx >= 0 && outIdx + 1 < args.length ? resolve(args[outIdx + 1]) : null;
    const doBench = args.includes("--bench");
    const doRun = args.includes("--run") || ((rawTarget === "aot" || target === "exoj") && doBench);
    const benchIters = parseFlagNum(args, "--iters", 20);

    const eng = await loadExocompEngine(mode);
    const t0 = performance.now();
    const engTarget =
      target === "exoj"
        ? (rawTarget.startsWith("exoj-")
            ? (strictMath && !rawTarget.endsWith("-strict") ? `${rawTarget}-strict` : rawTarget)
            : (strictMath ? "exoj-strict" : "exoj"))
        : target === "jit"
          ? "exoir"
          : target === "tpde"
            ? "llvm"
            : target;
    const res = eng.aotCompileJs(code, engTarget);
    const dt = performance.now() - t0;

    if ((res.status === "completed" || res.ok === true) && outPath) {
      if (target === "wasm") {
        writeFileSync(outPath, Buffer.from(res.wasmHex, "hex"));
      } else if (target === "exoj") {
        writeFileSync(outPath, Buffer.from(String(res.exojHex ?? ""), "hex"));
      } else if (target === "jit") {
        writeFileSync(outPath, Buffer.from(res.exoIrHex, "hex"));
      } else {
        writeFileSync(outPath, String(res.llvmIr ?? ""), "utf8");
      }
    }

    let tpdeReport: any = undefined;
    let aotNativeReport: any = undefined;
    let benchReport: any = undefined;
    if (target === "exoj" && (doRun || doBench) && res.ok === true && typeof res.exojHex === "string") {
      const exojBin = process.env.EXOCOMP_EXOJ_BIN || join(ROOT_DIR, "native", "jit", "exocomp-jit");
      if (!existsSync(exojBin)) {
        eng.close();
        const errPayload = {
          status: "faulted",
          kind: "ExojRunnerNotBuilt",
          message: `Pure-C11 EXOJ trampoline not found at ${exojBin}`,
          hint: "Build it once with: npm run build:pure-native",
          elapsedMs: Number(dt.toFixed(3)),
        };
        if (jsonOut) console.log(JSON.stringify(errPayload));
        else console.error(`Error: ${errPayload.message}\nHint: ${errPayload.hint}`);
        process.exit(1);
      }
      const exojIters = doBench ? benchIters : parseFlagNum(args, "--iters", 1);
      const exojWarmup = doBench ? Math.min(5, Math.max(1, Math.floor(exojIters / 4))) : 0;
      const exojMem = Math.max(maxMem, 1024 * 1024);
      const exojFuel = Math.max(fuel, 10_000_000);
      const runOut = execFileSync(
        exojBin,
        ["-", "--iters", String(exojIters), "--warmup", String(exojWarmup), "--fuel", String(exojFuel), "--max-mem", String(exojMem)],
        { input: Buffer.from(res.exojHex, "hex"), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      ).trim();
      aotNativeReport = JSON.parse(runOut);
      if (doBench) {
        const jsStripped = stripTypeScriptTypes(`function __v8(){\n${code}\n}`, { mode: "transform" });
        const v8Fn = new Function(`${jsStripped}\nreturn __v8;`)() as () => unknown;
        const v8Val = v8Fn();
        for (let i = 0; i < 10; i++) v8Fn();
        const v8Reps = Math.max(benchIters, 20);
        const tV80 = performance.now();
        for (let i = 0; i < v8Reps; i++) v8Fn();
        const v8Us = ((performance.now() - tV80) * 1000) / v8Reps;
        const jitUs = Number(aotNativeReport.runUs ?? 0);
        benchReport = {
          value: aotNativeReport.value,
          parity: v8Val === aotNativeReport.value || (typeof v8Val === "number" && typeof aotNativeReport.value === "number" && Math.abs(v8Val - aotNativeReport.value) <= 1e-11 * Math.max(1, Math.abs(v8Val))),
          exojRunUs: jitUs,
          v8Us: Number(v8Us.toFixed(3)),
          speedupVsV8: Number((v8Us / Math.max(jitUs, 0.001)).toFixed(2)),
        };
      }
    } else if (target === "llvm" && (doRun || doBench) && res.status === "completed" && res.hasMain) {
      if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
      const irText = String(res.llvmIr ?? "");
      const irHash = createHash("sha256").update(irText).digest("hex").slice(0, 16);
      const binPath = join(CACHE_DIR, `aot-${irHash}.bin`);
      let cached = existsSync(binPath);
      let clangMs = 0;
      if (!cached) {
        const llPath = join(CACHE_DIR, `aot-${irHash}.ll`);
        const drvPath = join(CACHE_DIR, `aot-${irHash}-drv.c`);
        writeFileSync(llPath, irText, "utf8");
        writeFileSync(
          drvPath,
          `#include <stdio.h>
#include <stdlib.h>
#include <time.h>
double exo_aot___exo_main(void);
static double now_ns(void){ struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return (double)ts.tv_sec*1e9 + (double)ts.tv_nsec; }
int main(int argc, char** argv){
  int iters = argc > 1 ? atoi(argv[1]) : 1;
  int warmup = argc > 2 ? atoi(argv[2]) : 0;
  if (iters < 1) iters = 1;
  double v = 0.0;
  for (int i = 0; i < warmup; i++) v = exo_aot___exo_main();
  double t0 = now_ns();
  for (int i = 0; i < iters; i++) v = exo_aot___exo_main();
  double t1 = now_ns();
  printf("{\\"value\\":%.17g,\\"runUs\\":%.4f}\\n", v, (t1 - t0) / 1000.0 / (double)iters);
  return 0;
}
`,
          "utf8",
        );
        const tc0 = performance.now();
        execFileSync("clang", ["-O3", "-Wno-override-module", llPath, drvPath, "-lm", "-o", binPath], { stdio: "pipe" });
        clangMs = performance.now() - tc0;
      }
      const runIters = doBench ? benchIters : parseFlagNum(args, "--iters", 1);
      const runWarmup = doBench ? Math.min(5, Math.max(1, Math.floor(runIters / 4))) : 0;
      const runOut = execFileSync(binPath, [String(runIters), String(runWarmup)], { encoding: "utf8" }).trim();
      const parsed = JSON.parse(runOut);
      aotNativeReport = {
        status: "completed",
        cached,
        clangCompileMs: Number(clangMs.toFixed(3)),
        value: parsed.value,
        runUs: parsed.runUs,
        binPath,
      };
      if (doBench) {
        const jsStripped = stripTypeScriptTypes(`function __v8(){\n${code}\n}`, { mode: "transform" });
        const v8Fn = new Function(`${jsStripped}\nreturn __v8;`)() as () => unknown;
        const v8Val = v8Fn();
        for (let i = 0; i < 10; i++) v8Fn();
        const v8Reps = Math.max(benchIters, 20);
        const tV80 = performance.now();
        for (let i = 0; i < v8Reps; i++) v8Fn();
        const v8Us = ((performance.now() - tV80) * 1000) / v8Reps;
        const aotUs = Number(parsed.runUs ?? 0);
        benchReport = {
          value: parsed.value,
          parity: v8Val === parsed.value || (typeof v8Val === "number" && typeof parsed.value === "number" && Math.abs(v8Val - parsed.value) <= 1e-12 * Math.max(1, Math.abs(v8Val))),
          aotRunUs: aotUs,
          v8Us: Number(v8Us.toFixed(3)),
          speedupVsV8: Number((v8Us / Math.max(aotUs, 0.001)).toFixed(2)),
        };
      }
    } else if ((target === "tpde" || target === "jit") && res.status === "completed") {
      const isCoreJit = target === "jit";
      if (!res.hasMain) {
        eng.close();
        const errPayload = {
          status: "rejected",
          kind: "JitNoEntry",
          message: "No __exo_main entry emitted for JIT execution",
          hint: "Ensure the script has top-level numeric code returning a value eligible for Phase 5 AOT.",
          elapsedMs: Number(dt.toFixed(3)),
        };
        if (jsonOut) console.log(JSON.stringify(errPayload));
        else console.error(`Error: ${errPayload.message} (${errPayload.hint})`);
        process.exit(1);
      }
      const tpdeBin = isCoreJit
        ? (process.env.EXOCOMP_JIT_BIN || join(ROOT_DIR, "native", "tpde-jit", "build", "exocomp-jit-core"))
        : (process.env.EXOCOMP_TPDE_BIN || join(ROOT_DIR, "native", "tpde-jit", "build", "exocomp-tpde-jit"));
      if (!existsSync(tpdeBin)) {
        eng.close();
        const errPayload = {
          status: "faulted",
          kind: "JitNotBuilt",
          message: `JIT host binary not found at ${tpdeBin}`,
          hint: isCoreJit ? "Build it once with: npm run build:jit" : "Build it once with: npm run build:tpde",
          elapsedMs: Number(dt.toFixed(3)),
        };
        if (jsonOut) console.log(JSON.stringify(errPayload));
        else console.error(`Error: ${errPayload.message}\nHint: ${errPayload.hint}`);
        process.exit(1);
      }
      const tpdeIters = doBench ? benchIters : parseFlagNum(args, "--iters", 1);
      const tpdeWarmup = doBench ? Math.min(5, Math.max(1, Math.floor(tpdeIters / 4))) : 0;
      const tpdeMem = Math.max(maxMem, 1024 * 1024);
      const jitFuel = Math.max(fuel, 10_000_000);
      let rawOut = "";
      try {
        if (isCoreJit) {
          rawOut = execFileSync(
            tpdeBin,
            ["-", "--iters", String(tpdeIters), "--warmup", String(tpdeWarmup), "--fuel", String(jitFuel), "--max-mem", String(tpdeMem)],
            { input: Buffer.from(String(res.exoIrHex ?? ""), "hex"), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
          ).trim();
        } else {
          rawOut = execFileSync(
            tpdeBin,
            ["-", "--entry", "exo_aot___exo_main", "--iters", String(tpdeIters), "--warmup", String(tpdeWarmup), "--max-mem", String(tpdeMem)],
            { input: String(res.llvmIr ?? ""), encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
          ).trim();
        }
      } catch (err: any) {
        rawOut = String(err?.stdout ?? "").trim();
        if (!rawOut) {
          eng.close();
          const errPayload = {
            status: "faulted",
            kind: "TpdeExecError",
            message: String(err?.stderr || err?.message || err),
            elapsedMs: Number(dt.toFixed(3)),
          };
          if (jsonOut) console.log(JSON.stringify(errPayload));
          else console.error(`TPDE error: ${errPayload.message}`);
          process.exit(1);
        }
      }
      tpdeReport = JSON.parse(rawOut);
      if (tpdeReport.status !== "completed") {
        eng.close();
        const errPayload = {
          status: "faulted",
          kind: "TpdeCompileError",
          stage: tpdeReport.stage,
          message: tpdeReport.error || "TPDE JIT compilation failed",
          tpde: tpdeReport,
          elapsedMs: Number(dt.toFixed(3)),
        };
        if (jsonOut) console.log(JSON.stringify(errPayload));
        else console.error(`TPDE ${tpdeReport.stage ?? "error"}: ${errPayload.message}`);
        process.exit(1);
      }
      if (doBench) {
        const jsStripped = stripTypeScriptTypes(`function __v8(){\n${code}\n}`, { mode: "transform" });
        const v8Fn = new Function(`${jsStripped}\nreturn __v8;`)() as () => unknown;
        const v8Val = v8Fn();
        for (let i = 0; i < 10; i++) v8Fn();
        const v8Reps = Math.max(benchIters, 20);
        const tV80 = performance.now();
        for (let i = 0; i < v8Reps; i++) v8Fn();
        const v8Us = ((performance.now() - tV80) * 1000) / v8Reps;
        const tpdeUs = Number(tpdeReport.runUs ?? 0);
        benchReport = {
          value: tpdeReport.value,
          parity: v8Val === tpdeReport.value || (typeof v8Val === "number" && typeof tpdeReport.value === "number" && Math.abs(v8Val - tpdeReport.value) <= 1e-12 * Math.max(1, Math.abs(v8Val))),
          tpdeCompileMs: tpdeReport.tpdeCompileMs,
          tpdeRunUs: tpdeUs,
          v8Us: Number(v8Us.toFixed(3)),
          speedupVsV8: Number((v8Us / Math.max(tpdeUs, 0.001)).toFixed(2)),
        };
      }
    } else if (doBench && res.status === "completed" && target === "wasm" && res.hasMain && typeof res.wasmHex === "string") {
      const wasmBuf = Buffer.from(res.wasmHex, "hex");
      const { instance } = await WebAssembly.instantiate(wasmBuf);
      const mainFn = (instance.exports as Record<string, () => number>).__exo_main;

      // Warmup Tier 0, Tier 1, and V8
      const vmWarm = eng.evalJs(code, Math.max(fuel, 10_000_000), maxMem);
      const aotVal = mainFn();
      const jsStripped = stripTypeScriptTypes(`function __v8(){\n${code}\n}`, { mode: "transform" });
      const v8Fn = new Function(`${jsStripped}\nreturn __v8;`)() as () => unknown;
      const v8Val = v8Fn();
      for (let i = 0; i < 5; i++) {
        mainFn();
        v8Fn();
      }

      const vmIters = Math.min(benchIters, 5);
      const tVm0 = performance.now();
      for (let i = 0; i < vmIters; i++) eng.evalJs(code, Math.max(fuel, 10_000_000), maxMem);
      const tier0Ms = (performance.now() - tVm0) / vmIters;

      const aotReps = Math.max(benchIters * 25, 200);
      const tAot0 = performance.now();
      for (let i = 0; i < aotReps; i++) mainFn();
      const tier1Ms = (performance.now() - tAot0) / aotReps;

      const tV80 = performance.now();
      for (let i = 0; i < aotReps; i++) v8Fn();
      const v8Ms = (performance.now() - tV80) / aotReps;

      benchReport = {
        value: aotVal,
        parity: vmWarm.status === "completed" && vmWarm.value === aotVal && v8Val === aotVal,
        tier0Ms: Number(tier0Ms.toFixed(4)),
        tier1Ms: Number(tier1Ms.toFixed(6)),
        v8Ms: Number(v8Ms.toFixed(6)),
        speedupVsTier0: Number((tier0Ms / Math.max(tier1Ms, 0.000001)).toFixed(1)),
        speedupVsV8: Number((v8Ms / Math.max(tier1Ms, 0.000001)).toFixed(2)),
      };
    }
    eng.close();

    if (jsonOut) {
      console.log(
        JSON.stringify({
          ...res,
          target: displayTarget,
          elapsedMs: Number(dt.toFixed(3)),
          outPath,
          ...(tpdeReport ? { tpde: tpdeReport } : {}),
          ...(aotNativeReport ? { aotNative: aotNativeReport } : {}),
          ...(benchReport ? { bench: benchReport } : {}),
        }),
      );
    } else if (res.status === "completed" || res.ok === true) {
      const expNames = (res.exported ?? []).map((e: any) => (e.simd ? `${e.name}[SIMD]` : e.name)).join(", ") || "none";
      const skipCount = (res.skipped ?? []).length;
      if (target === "exoj") {
        const runPart = aotNativeReport
          ? ` · value=${aotNativeReport.value} · fuel=${aotNativeReport.fuelUsed} · run=${aotNativeReport.runUs}us`
          : "";
        console.log(
          `AOT (exoj/${res.arch ?? "native"}) · ${res.exojBytes}B .exoj (code=${res.codeBytes}B)${runPart} · ${dt.toFixed(2)}ms${outPath ? ` · wrote ${outPath}` : ""}`,
        );
        if (benchReport) {
          console.log(
            `  BENCH: value=${benchReport.value} · parity=${benchReport.parity ? "OK" : "DIFF"} · EXOJ=${benchReport.exojRunUs}us · V8=${benchReport.v8Us}us (${benchReport.speedupVsV8}x vs V8)`,
          );
        }
      } else if ((target === "tpde" || target === "jit") && tpdeReport) {
        console.log(
          `AOT (${displayTarget}) · ${tpdeReport.arch}/${tpdeReport.os} · value=${tpdeReport.value} · jitCompile=${tpdeReport.tpdeCompileMs}ms (total=${tpdeReport.totalCompileMs}ms) · run=${tpdeReport.runUs}us · mapped=${tpdeReport.mappedBytes}B · scratch=${tpdeReport.scratchBytesUsed}B${outPath ? ` · wrote ${outPath}` : ""}`,
        );
        if (benchReport) {
          console.log(
            `  BENCH: value=${benchReport.value} · parity=${benchReport.parity ? "OK" : "DIFF"} · JIT=${benchReport.tpdeRunUs}us · V8=${benchReport.v8Us}us (${benchReport.speedupVsV8}x vs V8)`,
          );
        }
      } else if (aotNativeReport) {
        console.log(
          `AOT (${displayTarget}) · clang -O3 · cached=${aotNativeReport.cached ? "yes" : "no"} · compile=${aotNativeReport.clangCompileMs}ms · value=${aotNativeReport.value} · run=${aotNativeReport.runUs}us${outPath ? ` · wrote ${outPath}` : ""}`,
        );
        if (benchReport) {
          console.log(
            `  BENCH: value=${benchReport.value} · parity=${benchReport.parity ? "OK" : "DIFF"} · AOT(-O3)=${benchReport.aotRunUs}us · V8=${benchReport.v8Us}us (${benchReport.speedupVsV8}x vs V8)`,
          );
        }
      } else {
        const sizeStr = target === "wasm" ? `${res.wasmBytes}B .wasm` : `${String(res.llvmIr ?? "").length}B .ll`;
        console.log(
          `AOT (${target}) · ${sizeStr} · exported=[${expNames}] · main=${res.hasMain ? "yes" : "no"} · fallback=${skipCount} · ${dt.toFixed(2)}ms${outPath ? ` · wrote ${outPath}` : ""}`,
        );
        if (benchReport) {
          console.log(
            `  BENCH: value=${benchReport.value} · parity=${benchReport.parity ? "OK" : "DIFF"} · Tier0=${benchReport.tier0Ms}ms · Tier1=${benchReport.tier1Ms}ms (${benchReport.speedupVsTier0}x vs Tier0) · V8=${benchReport.v8Ms}ms (${benchReport.speedupVsV8}x vs V8)`,
          );
        }
      }
      for (const s of res.skipped ?? []) {
        console.log(`  fallback ${s.name}: ${s.reason}`);
      }
    } else {
      console.log(formatHuman(res, dt));
    }
    process.exit(res.status === "completed" || res.ok === true ? 0 : 1);
  } else if (cmd === "diff") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp diff <file.ts|-e 'code'> [--json]");
      process.exit(2);
    }
    const eng = await loadExocompEngine(mode);
    const tExo = performance.now();
    const exoEnv = eng.evalJs(code, fuel, maxMem);
    const exoMs = performance.now() - tExo;
    eng.close();

    let v8Status: "completed" | "error" = "completed";
    let v8Val: unknown;
    let v8Err: string | undefined;
    const tV8 = performance.now();
    try {
      const bodyOnly = stripTypeScriptTypes(`function __exo_main() {\n${code}\n}`, { mode: "transform" });
      const rawV8 = new Function(`"use strict";\n${bodyOnly}\nreturn __exo_main();`)();
      v8Val = rawV8 === undefined ? { __exo: "undefined" } : JSON.parse(JSON.stringify(rawV8));
    } catch (err: any) {
      v8Status = "error";
      v8Err = String(err?.message ?? err);
    }
    const v8Ms = performance.now() - tV8;

    const match =
      exoEnv.status === "completed" &&
      v8Status === "completed" &&
      JSON.stringify(exoEnv.value) === JSON.stringify(v8Val);

    const report = {
      parity: match,
      engine: mode,
      exocomp: { status: exoEnv.status, value: exoEnv.value, kind: exoEnv.kind, message: exoEnv.message, ms: Number(exoMs.toFixed(3)), fuelUsed: exoEnv.fuelUsed ?? 0 },
      v8: { status: v8Status, value: v8Val, error: v8Err, ms: Number(v8Ms.toFixed(3)) },
    };
    if (jsonOut) {
      console.log(JSON.stringify(report));
    } else if (match) {
      console.log(
        `DIFF MATCH (${mode} == V8) · value=${JSON.stringify(exoEnv.value)} · exocomp=${report.exocomp.ms}ms (${report.exocomp.fuelUsed} fuel) · v8=${report.v8.ms}ms`,
      );
    } else {
      console.log(`DIFF MISMATCH (${mode} != V8)`);
      console.log(`  exocomp: ${JSON.stringify(report.exocomp)}`);
      console.log(`  v8:      ${JSON.stringify(report.v8)}`);
    }
    process.exit(match ? 0 : 1);
  } else if (cmd === "repl") {
    const eng = await loadExocompEngine(mode);
    let curFuel = fuel;
    let replMode: "auto" | "dyn" | "jit" | "wasm" = "auto";
    let curBranch = "main";
    const branches = new Map<string, { state: Uint8Array; history: Uint8Array[] }>();
    const initState = eng.sessionCreateJs(maxMem, JSON.stringify({ repl: true }));
    branches.set("main", { state: initState, history: [initState] });

    const active = () => branches.get(curBranch)!;
    const isTty = Boolean(process.stdin.isTTY);
    if (isTty) {
      console.log(`Exocomp v${VERSION} Stateful Code Mode REPL (${mode}, EXOC v2, caps: none, fuel=${curFuel}). Type .help or :help for commands.`);
    }
    const prompt = () => {
      if (isTty) process.stdout.write(`exo[${curBranch}]> `);
    };
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    prompt();
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) {
        prompt();
        continue;
      }
      if (line === ":quit" || line === ":exit" || line === ".exit" || line === ".quit") break;
      if (line === ":help" || line === ".help") {
        console.log(
          "Commands: .help  .vars  .save <file.exoc>  .load <file.exoc>  .fork [name]  .switch <name>  .branches  .rollback  .verify  .mode auto|dyn|jit|wasm  .fuel [n]  .check <code>  .inspect <code>  .aot [wasm|llvm] <code>  .reset  .exit",
        );
        prompt();
        continue;
      }
      if (line === ":reset" || line === ".reset") {
        const fresh = eng.sessionCreateJs(maxMem, JSON.stringify({ repl: true }));
        branches.set(curBranch, { state: fresh, history: [fresh] });
        console.log("[repl reset]");
        prompt();
        continue;
      }
      if (line === ".vars" || line === ":vars") {
        const vr = eng.sessionVerifyJs(active().state);
        console.log(JSON.stringify(vr.vars ?? []));
        prompt();
        continue;
      }
      if (line === ".verify" || line === ":verify") {
        console.log(JSON.stringify(eng.sessionVerifyJs(active().state)));
        prompt();
        continue;
      }
      if (line === ".branches" || line === ":branches") {
        const list = [...branches.entries()].map(([k, v]) => `${k === curBranch ? "*" : " "} ${k} (${v.state.length}B, turns=${v.history.length - 1})`);
        console.log(list.join("\n"));
        prompt();
        continue;
      }
      if (line === ".rollback" || line === ":rollback") {
        const b = active();
        if (b.history.length > 1) {
          b.history.pop();
          b.state = b.history[b.history.length - 1]!;
          console.log(`[rolled back to turn ${b.history.length - 1}]`);
        } else {
          console.log("[already at initial turn 0]");
        }
        prompt();
        continue;
      }
      if (line.startsWith(".fork") || line.startsWith(":fork")) {
        const name = line.slice(5).trim() || `branch-${branches.size}`;
        const copy = new Uint8Array(active().state);
        branches.set(name, { state: copy, history: [copy] });
        curBranch = name;
        console.log(`[forked '${name}' (${copy.length} bytes, O(1) EXOC v2)]`);
        prompt();
        continue;
      }
      if (line.startsWith(".switch ") || line.startsWith(":switch ")) {
        const name = line.slice(8).trim();
        if (branches.has(name)) {
          curBranch = name;
          console.log(`[switched to branch '${curBranch}']`);
        } else {
          console.log(`Unknown branch '${name}'. Available: ${[...branches.keys()].join(", ")}`);
        }
        prompt();
        continue;
      }
      if (line.startsWith(".save ") || line.startsWith(":save ")) {
        const outPath = resolve(line.slice(6).trim());
        writeFileSync(outPath, active().state);
        const vr = eng.sessionVerifyJs(active().state);
        console.log(`[saved EXOC v2 snapshot: ${outPath} (${active().state.length} bytes, turns=${vr.turnCount ?? 0})]`);
        prompt();
        continue;
      }
      if (line.startsWith(".load ") || line.startsWith(":load ")) {
        const inPath = resolve(line.slice(6).trim());
        const raw = new Uint8Array(readFileSync(inPath));
        const vr = eng.sessionVerifyJs(raw);
        if (vr.status === "completed" && vr.ok) {
          branches.set(curBranch, { state: raw, history: [raw] });
          console.log(`[loaded EXOC v2 snapshot: ${inPath} (${raw.length} bytes, vars=${(vr.vars ?? []).join(",")})]`);
        } else {
          console.log(`SnapshotError: ${vr.message ?? "verification failed"}`);
        }
        prompt();
        continue;
      }
      if (line.startsWith(".mode ") || line.startsWith(":mode ")) {
        const m = line.slice(6).trim();
        if (m === "auto" || m === "dyn" || m === "jit" || m === "wasm") {
          replMode = m;
          console.log(`[mode=${replMode}]`);
        } else {
          console.log("Usage: .mode auto|dyn|jit|wasm");
        }
        prompt();
        continue;
      }
      if (line === ".fuel" || line === ":fuel") {
        const vr = eng.sessionVerifyJs(active().state);
        console.log(`[fuelLimit=${curFuel}, totalFuel=${vr.totalFuel ?? 0}]`);
        prompt();
        continue;
      }
      if (line.startsWith(":fuel ") || line.startsWith(".fuel ")) {
        const nf = Number(line.slice(6).trim());
        if (Number.isFinite(nf) && nf > 0) {
          curFuel = Math.floor(nf);
          console.log(`[fuel=${curFuel}]`);
        } else {
          console.log("Usage: .fuel <positive integer>");
        }
        prompt();
        continue;
      }
      if (line.startsWith(":check ") || line.startsWith(".check ")) {
        const env = eng.checkJs(line.slice(7));
        console.log(JSON.stringify(env));
        prompt();
        continue;
      }
      if (line.startsWith(":inspect ") || line.startsWith(".inspect ")) {
        const info = eng.inspectJs(line.slice(9));
        console.log(JSON.stringify(info));
        prompt();
        continue;
      }
      if (line.startsWith(":aot ") || line.startsWith(".aot ")) {
        const rest = line.slice(5).trim();
        const target: "wasm" | "llvm" = rest.startsWith("llvm ") ? "llvm" : "wasm";
        const src = rest.startsWith("llvm ") ? rest.slice(5) : rest.startsWith("wasm ") ? rest.slice(5) : rest;
        const out = eng.aotCompileJs(src, target);
        console.log(JSON.stringify(out));
        prompt();
        continue;
      }

      const b = active();
      const isDecl = /^(const|let|var|function|async\s+function|class|interface|type|enum)\b/.test(line);
      const t0 = performance.now();
      const res = eng.sessionEvalJs(b.state, line, "", curFuel, maxMem);
      const dt = performance.now() - t0;
      if (res.stateBytes) {
        b.state = res.stateBytes;
        b.history.push(res.stateBytes);
      }
      if (isDecl && res.envelope.status === "completed" && (res.envelope.value as any)?.__exo === "undefined") {
        console.log("undefined");
      } else {
        console.log(jsonOut ? JSON.stringify(res.envelope) : formatHuman(res.envelope, dt));
      }
      prompt();
    }
    eng.close();
    process.exit(0);
  } else if (cmd === "test") {
    const targetPath = args[1];
    if (!targetPath || targetPath.startsWith("-")) {
      console.error("Error: missing file or directory. Usage: exocomp test <dir|file.ts> [--diff] [--aot] [--filter <substr>] [--fail-fast] [--json]");
      process.exit(2);
    }
    const checkDiff = args.includes("--diff");
    const failFast = args.includes("--fail-fast");
    const filtIdx = args.indexOf("--filter");
    const filterSub = filtIdx >= 0 && filtIdx + 1 < args.length ? args[filtIdx + 1] : null;
    const absTarget = resolve(targetPath);
    const st = statSync(absTarget);
    let files: string[] = st.isDirectory()
      ? readdirSync(absTarget)
          .filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
          .sort()
          .map((f) => join(absTarget, f))
      : [absTarget];
    if (filterSub) {
      files = files.filter((f) => f.includes(filterSub));
    }

    const eng = await loadExocompEngine(mode);
    const evalHybrid = useAot ? createHybridEvaluator(eng) : null;
    const results: Array<{ file: string; ok: boolean; ms: number; fuelUsed: number; tier?: number; value?: unknown; error?: string }> = [];
    let passed = 0;
    let tier1Hits = 0;
    const tAll = performance.now();

    for (const f of files) {
      const code = readFileSync(f, "utf8");
      const t0 = performance.now();
      const env: any = evalHybrid ? await evalHybrid(code, fuel, maxMem) : eng.evalJs(code, fuel, maxMem);
      const ms = Number((performance.now() - t0).toFixed(2));
      if (env.tier === 1) tier1Hits += 1;
      let ok = env.status === "completed";
      let error = ok ? undefined : `${env.kind ?? env.status}: ${env.message ?? ""}`;

      if (ok && checkDiff) {
        try {
          const bodyOnly = stripTypeScriptTypes(`function __exo_main() {\n${code}\n}`, { mode: "transform" });
          const rawV8 = new Function(`"use strict";\n${bodyOnly}\nreturn __exo_main();`)();
          const v8Val = rawV8 === undefined ? { __exo: "undefined" } : JSON.parse(JSON.stringify(rawV8));
          if (JSON.stringify(env.value) !== JSON.stringify(v8Val)) {
            ok = false;
            error = `V8 parity mismatch: exo=${JSON.stringify(env.value)} vs v8=${JSON.stringify(v8Val)}`;
          }
        } catch (err: any) {
          ok = false;
          error = `V8 error: ${String(err?.message ?? err)}`;
        }
      }
      if (ok) passed += 1;
      results.push({ file: f, ok, ms, fuelUsed: env.fuelUsed ?? 0, ...(useAot ? { tier: env.tier ?? 0 } : {}), value: env.value, error });
      if (!ok && failFast) break;
    }
    eng.close();
    const totalMs = Number((performance.now() - tAll).toFixed(1));
    const report = {
      ok: passed === files.length && results.length === files.length,
      passed,
      failed: results.length - passed,
      ran: results.length,
      total: files.length,
      diff: checkDiff,
      ...(useAot ? { aot: true, tier1Hits } : {}),
      ...(filterSub ? { filter: filterSub } : {}),
      totalMs,
      results,
    };
    if (jsonOut) {
      console.log(JSON.stringify(report));
    } else {
      for (const r of results) {
        const tierTag = useAot ? `, tier=${r.tier ?? 0}` : "";
        console.log(`${r.ok ? "PASS" : "FAIL"} ${r.file} (${r.ms}ms, ${r.fuelUsed} fuel${tierTag})${r.error ? ` — ${r.error}` : ""}`);
      }
      console.log(`\nEXOCOMP TEST: ${passed}/${files.length} passed (${totalMs}ms${checkDiff ? ", V8 diff verified" : ""}${useAot ? `, tier1=${tier1Hits}` : ""})`);
    }
    process.exit(report.ok ? 0 : 1);
  } else if (cmd === "trace") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp trace <file.ts|-e 'code'> [--json]");
      process.exit(2);
    }
    const eng = await loadExocompEngine(mode);
    const tInsp0 = performance.now();
    const inspect = eng.inspectJs(code);
    const compileMs = Number((performance.now() - tInsp0).toFixed(3));
    const aot = eng.aotCompileJs(code, "wasm");
    const tRun0 = performance.now();
    const runEnv = eng.evalJs(code, fuel, maxMem);
    const runMs = Number((performance.now() - tRun0).toFixed(3));
    eng.close();

    const report = {
      status: runEnv.status,
      engine: mode,
      caps: "none",
      compileMs,
      runMs,
      bytecode:
        inspect.status === "completed"
          ? {
              verified: true,
              fnCount: inspect.fnCount,
              codeCount: inspect.codeCount,
              constCount: inspect.constCount,
              icCount: inspect.icCount,
              typeAnnotations: inspect.typeAnnotations,
              tools: inspect.tools ?? [],
            }
          : { verified: false, error: inspect.message },
      aotAdvisor:
        aot.status === "completed"
          ? {
              eligible: (aot.exported ?? []).map((e: any) => e.name),
              fallback: aot.skipped ?? [],
              wasmBytes: aot.wasmBytes,
            }
          : { eligible: [], fallback: [] },
      execution: runEnv,
    };
    if (jsonOut) {
      console.log(JSON.stringify(report));
    } else {
      console.log(
        `TRACE (${mode}, caps: none) · status=${report.status} · compile=${compileMs}ms · run=${runMs}ms · fuel=${runEnv.fuelUsed ?? 0} · mem=${runEnv.memBytes ?? 0}B`,
      );
      if (report.bytecode.verified) {
        console.log(
          `  bytecode: fns=${report.bytecode.fnCount} insts=${report.bytecode.codeCount} pics=${report.bytecode.icCount} tsTypes=${report.bytecode.typeAnnotations} tools=[${(report.bytecode.tools as string[]).join(", ") || "none"}]`,
        );
      }
      console.log(
        `  aotAdvisor: tier1Eligible=[${(report.aotAdvisor.eligible as string[]).join(", ") || "none"}] · tier0Fallback=${(report.aotAdvisor.fallback as any[]).length}`,
      );
      console.log(`  result: ${runEnv.status === "completed" ? JSON.stringify(runEnv.value) : `${runEnv.kind}: ${runEnv.message}`}`);
    }
    process.exit(runEnv.status === "completed" ? 0 : 1);
  } else if (cmd === "explain") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp explain <file.ts|-e 'code'> [--json]");
      process.exit(2);
    }
    const eng = await loadExocompEngine(mode);
    const report = explainCode(eng, code) as any;
    eng.close();
    if (report.status !== "completed") {
      if (jsonOut) console.log(JSON.stringify(report));
      else console.error(formatHuman(report, 0));
      process.exit(1);
    }
    if (jsonOut) {
      console.log(JSON.stringify(report));
    } else {
      console.log(`EXOCOMP EXPLAIN (${mode}, caps: none)`);
      console.log(`  Security & Tools: OK · static tools=[${report.tools.join(", ") || "none"}]`);
      console.log(
        `  Bytecode (Tier 0): fns=${report.bytecode.fnCount} insts=${report.bytecode.codeCount} pics=${report.bytecode.icCount} tsTypes=${report.bytecode.typeAnnotations}`,
      );
      const mainTierLabel = report.hasMainTier1
        ? report.mainSimd
          ? "Tier 1 WASM AOT + 128-bit SIMD (__exo_main)"
          : "Tier 1 WASM AOT (__exo_main)"
        : report.llvmHasMain
          ? "Tier 0 Bytecode VM (LLVM AOT __exo_main eligible)"
          : "Tier 0 Bytecode VM";
      console.log(
        `  Top-level script: ${mainTierLabel}${report.usesMemory ? " [linear-mem]" : ""} · wasm=${report.wasmBytes}B · llvmIr=${report.llvmIrBytes}B`,
      );
      for (const f of report.tier1Functions) {
        const badge = f.simd ? "Tier 1 WASM AOT + 128-bit SIMD" : "Tier 1 WASM AOT";
        console.log(`  ✓ ${f.name}(${f.params} args) -> [${badge}${f.usesMemory ? ", linear-mem" : ""}]`);
      }
      for (const s of report.tier0Fallbacks) {
        console.log(`  • ${s.name} -> [Tier 0 VM fallback] (${s.reason})`);
        console.log(`      hint: ${s.hint}`);
      }
    }
    process.exit(0);
  } else if (cmd === "profile") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp profile <file.ts|-e 'code'> [--iters N] [--compare-v8] [--json]");
      process.exit(2);
    }
    const iters = parseFlagNum(args, "--iters", 10);
    const compareV8 = args.includes("--compare-v8");
    const eng = await loadExocompEngine(mode);
    const report = explainCode(eng, code) as any;
    if (report.status !== "completed") {
      eng.close();
      if (jsonOut) console.log(JSON.stringify(report));
      else console.error(formatHuman(report, 0));
      process.exit(1);
    }

    const medianOf = (xs: number[]): number => {
      const s = [...xs].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)] ?? 0;
    };

    // Tier 0 VM measurement (1 cold + `iters` warm)
    const t0Cold = performance.now();
    const vmEnv = eng.evalJs(code, fuel, maxMem);
    const tier0ColdMs = performance.now() - t0Cold;
    const tier0Samples: number[] = [];
    if (vmEnv.status === "completed") {
      for (let i = 0; i < iters; i++) {
        const ts = performance.now();
        eng.evalJs(code, fuel, maxMem);
        tier0Samples.push(performance.now() - ts);
      }
    }
    const tier0MedianMs = tier0Samples.length > 0 ? medianOf(tier0Samples) : tier0ColdMs;

    // Tier 1 WASM AOT measurement if __exo_main eligible
    let tier1: { eligible: boolean; simd: boolean; wasmBytes: number; compileMs?: number; medianMs?: number; speedupVsTier0?: number; value?: number } = {
      eligible: false,
      simd: false,
      wasmBytes: report.wasmBytes ?? 0,
    };
    if (report.hasMain) {
      const tc0 = performance.now();
      const aot = eng.aotCompileJs(code, "wasm");
      const { instance } = await WebAssembly.instantiate(Buffer.from(String(aot.wasmHex), "hex"));
      const compileMs = performance.now() - tc0;
      const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
      const aotVal = mainFn();
      const reps = 50;
      const t1Samples: number[] = [];
      for (let i = 0; i < iters; i++) {
        const ts = performance.now();
        let acc = 0;
        for (let r = 0; r < reps; r++) acc += mainFn();
        if (acc === -999999999) console.log(acc);
        t1Samples.push((performance.now() - ts) / reps);
      }
      const t1Med = medianOf(t1Samples);
      tier1 = {
        eligible: true,
        simd: Boolean(report.mainSimd),
        wasmBytes: Number(aot.wasmBytes ?? 0),
        compileMs: Number(compileMs.toFixed(3)),
        medianMs: Number(t1Med.toFixed(5)),
        speedupVsTier0: t1Med > 0 ? Number((tier0MedianMs / t1Med).toFixed(2)) : undefined,
        value: Object.is(aotVal, -0) ? 0 : aotVal,
      };
    }

    // Optional Node.js V8 comparison & parity check
    let v8: { medianMs: number; parity: boolean; tier1SpeedupVsV8?: number; tier0SpeedupVsV8?: number } | undefined;
    if (compareV8) {
      const bodyOnly = stripTypeScriptTypes(`function __exo_main() {\n${code}\n}`, { mode: "transform" });
      const v8Fn = new Function(`"use strict";\n${bodyOnly}\nreturn __exo_main();`) as () => unknown;
      const v8Val = v8Fn();
      const v8Reps = tier1.eligible ? 50 : 1;
      const v8Samples: number[] = [];
      for (let i = 0; i < iters; i++) {
        const ts = performance.now();
        for (let r = 0; r < v8Reps; r++) v8Fn();
        v8Samples.push((performance.now() - ts) / v8Reps);
      }
      const v8Med = medianOf(v8Samples);
      const refVal = tier1.eligible ? tier1.value : vmEnv.value;
      const parity = JSON.stringify(refVal) === JSON.stringify(v8Val);
      v8 = {
        medianMs: Number(v8Med.toFixed(5)),
        parity,
        tier1SpeedupVsV8: tier1.eligible && (tier1.medianMs ?? 0) > 0 ? Number((v8Med / tier1.medianMs!).toFixed(2)) : undefined,
        tier0SpeedupVsV8: tier0MedianMs > 0 ? Number((v8Med / tier0MedianMs).toFixed(2)) : undefined,
      };
    }
    eng.close();

    const profileObj = {
      status: vmEnv.status,
      engine: mode,
      caps: "none" as const,
      iters,
      value: vmEnv.value,
      tools: report.tools,
      bytecode: report.bytecode,
      tier0: {
        coldMs: Number(tier0ColdMs.toFixed(3)),
        medianMs: Number(tier0MedianMs.toFixed(3)),
        fuelUsed: vmEnv.fuelUsed ?? 0,
        memBytes: vmEnv.memBytes ?? 0,
      },
      tier1,
      llvmHasMain: Boolean(report.llvmHasMain),
      llvmIrBytes: report.llvmIrBytes ?? 0,
      tier1Functions: report.tier1Functions,
      tier0Fallbacks: report.tier0Fallbacks,
      ...(v8 ? { v8 } : {}),
    };
    if (jsonOut) {
      console.log(JSON.stringify(profileObj));
    } else {
      console.log(`EXOCOMP PROFILE (${mode}, caps: none, iters=${iters})`);
      console.log(`  Result: ${JSON.stringify(profileObj.value)} · tools=[${profileObj.tools.join(", ") || "none"}]`);
      console.log(
        `  Tier 0 VM: median=${profileObj.tier0.medianMs}ms (cold=${profileObj.tier0.coldMs}ms) · fuel=${profileObj.tier0.fuelUsed} · mem=${profileObj.tier0.memBytes}B · insts=${profileObj.bytecode.codeCount}`,
      );
      if (tier1.eligible) {
        console.log(
          `  Tier 1 WASM${tier1.simd ? " + 128-bit SIMD" : ""}: median=${tier1.medianMs}ms (compile=${tier1.compileMs}ms, ${tier1.wasmBytes}B) · ${tier1.speedupVsTier0}x vs Tier 0`,
        );
      } else {
        console.log(`  Tier 1 WASM: fallback to Tier 0 (llvmHasMain=${profileObj.llvmHasMain ? "yes" : "no"})`);
      }
      if (v8) {
        console.log(
          `  Node.js V8: median=${v8.medianMs}ms · parity=${v8.parity ? "OK" : "MISMATCH"}${v8.tier1SpeedupVsV8 != null ? ` · Tier 1=${v8.tier1SpeedupVsV8}x vs V8` : ""}`,
        );
      }
    }
    process.exit(vmEnv.status === "completed" ? 0 : 1);
  } else if (cmd === "doctor") {
    const t0 = performance.now();
    const eng = await loadExocompEngine(mode);
    const loadMs = Number((performance.now() - t0).toFixed(1));
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

    checks.push({
      name: "engine",
      ok: true,
      detail: `${eng.mode} WASM (${(eng.wasmBytes / 1024).toFixed(0)}KB, cacheHit=${eng.cacheHit}, loadMs=${loadMs}ms, caps=none)`,
    });

    const pTs = eng.evalJs("const add = (a: number, b: number): number => a + b; return add(20, 22);", 50_000, maxMem);
    checks.push({ name: "strictTsEval", ok: pTs.status === "completed" && pTs.value === 42, detail: `value=${JSON.stringify(pTs.value)}` });

    const pSec = eng.evalJs("eval('1+1')", 50_000, maxMem);
    checks.push({
      name: "securityGate",
      ok: pSec.status === "rejected" && pSec.kind === "ForbiddenConstruct",
      detail: `${pSec.status}:${pSec.kind}`,
    });

    const tRe0 = performance.now();
    const pRe = eng.evalJs('return /^(a+)+b$/.test("a".repeat(32) + "c");', 200_000, maxMem);
    const reMs = Number((performance.now() - tRe0).toFixed(2));
    checks.push({
      name: "linearNfaRegExp",
      ok: pRe.status === "completed" && pRe.value === false && reMs < 1000,
      detail: `value=${pRe.value}, ${reMs}ms`,
    });

    const pAot = eng.aotCompileJs("function sq(x: number): number { return x * x; }", "wasm");
    let aotOk = false;
    if (pAot.status === "completed" && typeof pAot.wasmHex === "string") {
      const { instance } = await WebAssembly.instantiate(Buffer.from(pAot.wasmHex, "hex"));
      aotOk = (instance.exports.sq as (x: number) => number)(7) === 49;
    }
    checks.push({
      name: "phase5WasmAot",
      ok: aotOk,
      detail: aotOk ? `sq(7)=49 (${pAot.wasmBytes}B .wasm)` : "failed",
    });

    const pSimd = eng.aotCompileJs(
      "function dot(a: Float64Array, b: Float64Array, n: number): number { let s: number = 0; for (let i: number = 0; i < n; i++) s += a[i] * b[i]; return s; }",
      "wasm",
    );
    let simdOk = false;
    if (pSimd.status === "completed" && pSimd.exported?.[0]?.simd === true && typeof pSimd.wasmHex === "string") {
      const { instance } = await WebAssembly.instantiate(Buffer.from(pSimd.wasmHex, "hex"));
      const mem = instance.exports.memory as WebAssembly.Memory;
      new Float64Array(mem.buffer, 0, 8).set([1, 2, 3, 4, 5, 6, 7, 8]);
      new Float64Array(mem.buffer, 64, 8).set([2, 2, 2, 2, 2, 2, 2, 2]);
      simdOk = (instance.exports.dot as (a: number, b: number, n: number) => number)(0, 64, 8) === 72;
    }
    checks.push({
      name: "phase5WasmSimd",
      ok: simdOk,
      detail: simdOk ? `v128 f64x2 dot(8)=72 (${pSimd.wasmBytes}B .wasm)` : "failed",
    });

    let clangVer = "not found";
    try {
      clangVer = execFileSync("clang", ["--version"], { encoding: "utf8" }).split("\n")[0]!.trim();
    } catch {
      // optional for WASM-only usage
    }
    checks.push({ name: "nativeToolchain", ok: true, detail: clangVer });

    eng.close();
    const allOk = checks.every((c) => c.ok);
    const report = { ok: allOk, version: VERSION, caps: "none", checks };
    if (jsonOut) {
      console.log(JSON.stringify(report));
    } else {
      console.log(`EXOCOMP DOCTOR v${VERSION} (${allOk ? "HEALTHY" : "ISSUES FOUND"})`);
      for (const c of checks) {
        console.log(`  [${c.ok ? "OK" : "FAIL"}] ${c.name}: ${c.detail}`);
      }
    }
    process.exit(allOk ? 0 : 1);
  } else if (cmd === "snapshot") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp snapshot <file.ts|-e 'code'> [--out snap.exoc] [--results '[...]'] [--json]");
      process.exit(2);
    }
    const resIdx = args.indexOf("--results");
    const resultsJson = resIdx >= 0 && resIdx + 1 < args.length ? args[resIdx + 1]! : "[]";
    const outIdx = args.indexOf("--out");
    const outPath = outIdx >= 0 && outIdx + 1 < args.length ? resolve(args[outIdx + 1]!) : undefined;

    const eng = await loadExocompEngine(mode);
    const env = eng.snapshotJs(code, resultsJson, fuel, maxMem);
    eng.close();

    let snapshotBytes = 0;
    if (typeof env.snapshot === "string" && env.snapshot.length > 0) {
      const bin = Buffer.from(env.snapshot, "hex");
      snapshotBytes = bin.length;
      if (outPath) {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, bin);
      }
    }
    if (jsonOut) {
      console.log(JSON.stringify({ ...env, snapshotBytes, outPath }));
    } else if (env.status === "suspended") {
      const calls = Array.isArray(env.calls) ? env.calls : [];
      console.log(
        `SUSPENDED (${mode}, caps: none) · ${calls.length} pending tool call(s) · ${snapshotBytes}B EXOC snapshot${outPath ? ` -> ${outPath}` : ""}`,
      );
      for (const c of calls) {
        console.log(`  call[${c.id}]: ${c.name}(${JSON.stringify(c.args)})`);
      }
    } else if (env.status === "completed") {
      console.log(`COMPLETED (${mode}) · value=${JSON.stringify(env.value)}`);
    } else {
      console.error(formatHumanError(env));
    }
    process.exit(env.status === "completed" || env.status === "suspended" ? 0 : 1);
  } else if (cmd === "resume") {
    const snapFile = args[1];
    if (!snapFile || snapFile.startsWith("-")) {
      console.error("Error: missing snapshot path. Usage: exocomp resume <snap.exoc> [--results '[...]'] [--out next.exoc] [--json]");
      process.exit(2);
    }
    const resIdx = args.indexOf("--results");
    const resultsJson = resIdx >= 0 && resIdx + 1 < args.length ? args[resIdx + 1]! : "[]";
    const outIdx = args.indexOf("--out");
    const outPath = outIdx >= 0 && outIdx + 1 < args.length ? resolve(args[outIdx + 1]!) : undefined;

    const rawBin = readFileSync(resolve(snapFile));
    const snapHex = rawBin.toString("hex");
    const eng = await loadExocompEngine(mode);
    const env = eng.resumeJs(snapHex, resultsJson, fuel, maxMem);
    eng.close();

    let snapshotBytes = 0;
    if (typeof env.snapshot === "string" && env.snapshot.length > 0) {
      const bin = Buffer.from(env.snapshot, "hex");
      snapshotBytes = bin.length;
      if (outPath) {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, bin);
      }
    }
    if (jsonOut) {
      console.log(JSON.stringify({ ...env, snapshotBytes, outPath }));
    } else if (env.status === "completed") {
      console.log(typeof env.value === "string" ? env.value : JSON.stringify(env.value));
    } else if (env.status === "suspended") {
      const calls = Array.isArray(env.calls) ? env.calls : [];
      console.log(
        `SUSPENDED (${mode}, caps: none) · ${calls.length} pending tool call(s) · ${snapshotBytes}B EXOC snapshot${outPath ? ` -> ${outPath}` : ""}`,
      );
    } else {
      console.error(formatHumanError(env));
    }
    process.exit(env.status === "completed" || env.status === "suspended" ? 0 : 1);
  } else if (cmd === "dts") {
    const inlineIdx = args.indexOf("-e");
    const code =
      inlineIdx >= 0 && inlineIdx + 1 < args.length
        ? args[inlineIdx + 1]
        : args[1] && !args[1].startsWith("-")
          ? readFileSync(resolve(args[1]), "utf8")
          : null;
    if (code == null) {
      console.error("Error: missing file or -e '<code>'. Usage: exocomp dts <file.ts|-e 'code'> [--out tools.d.ts] [--json]");
      process.exit(2);
    }
    const outIdx = args.indexOf("--out");
    const outPath = outIdx >= 0 && outIdx + 1 < args.length ? resolve(args[outIdx + 1]!) : undefined;

    const eng = await loadExocompEngine(mode);
    const check = eng.checkJs(code);
    eng.close();
    if (check.status !== "completed") {
      if (jsonOut) console.log(JSON.stringify(check));
      else console.error(formatHumanError(check));
      process.exit(1);
    }

    const tools: string[] = Array.isArray(check.tools) ? check.tools : [];
    const dts = renderToolsDts(tools);
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, dts, "utf8");
    }
    if (jsonOut) {
      console.log(JSON.stringify({ status: "completed", tools, dts, outPath }));
    } else if (outPath) {
      console.log(`Wrote ${dts.length}B TypeScript tool declarations (${tools.length} tool(s)) to ${outPath}`);
    } else {
      process.stdout.write(dts);
    }
    process.exit(0);
  } else if (cmd === "serve") {
    const portIdx = args.indexOf("--port");
    const port = portIdx >= 0 && portIdx + 1 < args.length ? Number(args[portIdx + 1]) : 8787;
    if (!Number.isFinite(port) || port < 0 || port > 65535) {
      console.error("Error: invalid --port value (expected 0..65535).");
      process.exit(2);
    }
    const hostIdx = args.indexOf("--host");
    const host = hostIdx >= 0 && hostIdx + 1 < args.length ? args[hostIdx + 1]! : "127.0.0.1";
    const enableCors = args.includes("--cors");
    const tokIdx = args.indexOf("--token");
    const bearerToken = tokIdx >= 0 && tokIdx + 1 < args.length ? args[tokIdx + 1]! : undefined;

    const eng = await loadExocompEngine(mode);
    const evalHybrid = createHybridEvaluator(eng);
    const startedAt = Date.now();
    let requestsTotal = 0;
    let evals = 0;
    let tier0Evals = 0;
    let tier1Evals = 0;
    let aotCacheHits = 0;
    let totalFuel = 0;
  let mcpSessSeq = 1;
  const mcpSessions = new Map<string, Uint8Array>();

    const readJsonBody = (req: any): Promise<any> =>
      new Promise((resolveBody, rejectBody) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 1024 * 1024) {
            rejectBody(new Error("Payload too large (>1MB)"));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf8").trim();
            resolveBody(raw ? JSON.parse(raw) : {});
          } catch {
            rejectBody(new Error("Invalid JSON body"));
          }
        });
        req.on("error", rejectBody);
      });

    const corsHeaders: Record<string, string> = enableCors
      ? {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "Content-Type, Authorization",
        }
      : {};

    const sendJson = (res: any, status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        ...corsHeaders,
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
    };

    const server = createServer(async (req, res) => {
      requestsTotal += 1;
      const rawUrl = req.url ?? "/";
      const [urlPath, queryStr = ""] = rawUrl.split("?");
      if (req.method === "OPTIONS" && enableCors) {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      if (req.method === "GET" && urlPath === "/") {
        sendJson(res, 200, {
          name: "exocomp",
          version: VERSION,
          engine: mode,
          caps: "none",
          endpoints: [
            { method: "GET", path: "/", description: "Self-describing API discovery schema" },
            { method: "GET", path: "/health", description: "Runtime health, engine mode, and cumulative eval/fuel metrics" },
            { method: "GET", path: "/metrics", description: "Prometheus metrics (or JSON with ?format=json)" },
            { method: "POST", path: "/eval", description: "Tier 0 strict TS/JS sandboxed eval ({ code, fuel?, maxMem? })" },
            { method: "POST", path: "/eval-hybrid", description: "Tier 1 WASM AOT (cached) + sound Tier 0 fallback ({ code, fuel?, maxMem? })" },
            { method: "POST", path: "/batch", description: "Execute multiple scripts in one request ({ scripts: string[], hybrid?, fuel?, maxMem? })" },
            { method: "POST", path: "/check", description: "Static security check + SPEC 5.2 tool manifest ({ code })" },
            { method: "POST", path: "/dts", description: "Generate ambient `declare const tools` TypeScript types ({ code })" },
            { method: "POST", path: "/explain", description: "Explain Tier 1 WASM AOT/SIMD eligibility vs Tier 0 fallback + hints ({ code })" },
            { method: "POST", path: "/profile", description: "Profile Tier 0 fuel/latency & Tier 1 WASM+SIMD compile/speedup ({ code, iters?, fuel?, maxMem? })" },
            { method: "POST", path: "/aot", description: "Phase 5 TS-guided AOT compile ({ code, target?: 'wasm'|'llvm' })" },
            { method: "POST", path: "/snapshot", description: "Run & capture SPEC 12 EXOC binary snapshot ({ code, results? })" },
            { method: "POST", path: "/resume", description: "Verify SHA-256 & resume EXOC snapshot ({ snapshot, results? })" },
          ],
        });
        return;
      }
      if (req.method === "GET" && urlPath === "/health") {
        sendJson(res, 200, { ok: true, version: VERSION, engine: mode, caps: "none", evals, tier0Evals, tier1Evals, aotCacheHits, totalFuel });
        return;
      }
      if (req.method === "GET" && urlPath === "/metrics") {
        const uptimeSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
        if (queryStr.includes("format=json")) {
          sendJson(res, 200, {
            version: VERSION,
            engine: mode,
            caps: "none",
            requestsTotal,
            evals,
            tier0Evals,
            tier1Evals,
            aotCacheHits,
            totalFuel,
            uptimeSeconds,
          });
          return;
        }
        const prom = [
          "# HELP exocomp_requests_total Total HTTP requests handled by exocomp serve.",
          "# TYPE exocomp_requests_total counter",
          `exocomp_requests_total ${requestsTotal}`,
          "# HELP exocomp_evals_total Total script evaluations executed.",
          "# TYPE exocomp_evals_total counter",
          `exocomp_evals_total ${evals}`,
          "# HELP exocomp_tier0_evals_total Evaluations executed on Tier 0 bytecode VM.",
          "# TYPE exocomp_tier0_evals_total counter",
          `exocomp_tier0_evals_total ${tier0Evals}`,
          "# HELP exocomp_tier1_evals_total Evaluations executed on Tier 1 WASM AOT.",
          "# TYPE exocomp_tier1_evals_total counter",
          `exocomp_tier1_evals_total ${tier1Evals}`,
          "# HELP exocomp_aot_cache_hits_total Content-addressed Tier 1 AOT cache hits.",
          "# TYPE exocomp_aot_cache_hits_total counter",
          `exocomp_aot_cache_hits_total ${aotCacheHits}`,
          "# HELP exocomp_fuel_used_total Cumulative deterministic VM fuel consumed.",
          "# TYPE exocomp_fuel_used_total counter",
          `exocomp_fuel_used_total ${totalFuel}`,
          "# HELP exocomp_uptime_seconds Server uptime in seconds.",
          "# TYPE exocomp_uptime_seconds gauge",
          `exocomp_uptime_seconds ${uptimeSeconds}`,
          "",
        ].join("\n");
        res.writeHead(200, {
          ...corsHeaders,
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "content-length": Buffer.byteLength(prom),
        });
        res.end(prom);
        return;
      }
      if (req.method === "GET" && urlPath === "/openapi.json") {
        const postJson = (summary: string, props: Record<string, unknown>, reqFields: string[] = ["code"]) => ({
          post: {
            summary,
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: props, required: reqFields },
                },
              },
            },
            responses: { "200": { description: "Exocomp JSON envelope" }, "422": { description: "Rejected or faulted isolate envelope" } },
          },
        });
        sendJson(res, 200, {
          openapi: "3.1.0",
          info: {
            title: "Exocomp Code Mode Sandbox API",
            version: VERSION,
            description: "Zero-capability (caps: none), native-TypeScript JS/TS sandbox with 128-bit WASM SIMD & LLVM IR AOT.",
          },
          "x-exocomp": { engine: mode, caps: "none", aotTargets: ["wasm", "llvm"], authRequired: Boolean(bearerToken) },
          paths: {
            "/health": { get: { summary: "Liveness & runtime telemetry", responses: { "200": { description: "Healthy" } } } },
            "/metrics": { get: { summary: "Prometheus text metrics exposition", responses: { "200": { description: "Prometheus metrics" } } } },
            "/openapi.json": { get: { summary: "OpenAPI 3.1 service schema", responses: { "200": { description: "OpenAPI document" } } } },
            "/eval": postJson("Evaluate strict TypeScript/JS in Tier 0 VM", { code: { type: "string" }, fuel: { type: "integer" }, maxMem: { type: "integer" } }),
            "/eval-hybrid": postJson("Evaluate with hybrid Tier 1 WASM AOT + Tier 0 fallback", { code: { type: "string" }, fuel: { type: "integer" }, maxMem: { type: "integer" } }),
            "/batch": postJson("Evaluate an array of scripts", { scripts: { type: "array", items: { type: "string" } }, hybrid: { type: "boolean" } }, ["scripts"]),
            "/check": postJson("Static syntax, security, verifier & SPEC 5.2 tool manifest audit", { code: { type: "string" } }),
            "/inspect": postJson("Inspect verified bytecode, Type Sidecar, PICs & tool manifest", { code: { type: "string" } }),
            "/dts": postJson("Generate ambient tools .d.ts from SPEC 5.2 static manifest", { code: { type: "string" } }),
            "/explain": postJson("Explain Tier 1 WASM AOT/SIMD eligibility vs Tier 0 fallback", { code: { type: "string" } }),
            "/profile": postJson("Profile Tier 0 VM & Tier 1 WASM+SIMD timing, fuel, and speedup", { code: { type: "string" }, iters: { type: "integer" }, fuel: { type: "integer" }, maxMem: { type: "integer" } }),
            "/aot": postJson("Compile typed numeric/SIMD kernels to standalone .wasm or LLVM .ll", { code: { type: "string" }, target: { type: "string", enum: ["wasm", "llvm"] } }),
            "/snapshot": postJson("Execute until host tool suspension & emit SHA-256 EXOC snapshot", { code: { type: "string" }, results: { type: "array" } }),
            "/resume": postJson("Verify SHA-256 & resume a suspended EXOC snapshot", { snapshot: { type: "string" }, results: { type: "array" } }, ["snapshot"]),
          },
        });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" });
        return;
      }
      if (bearerToken) {
        const auth = String(req.headers?.authorization ?? "");
        if (auth !== `Bearer ${bearerToken}`) {
          sendJson(res, 401, { ok: false, error: "Unauthorized: missing or invalid Bearer token" });
          return;
        }
      }
      let body: any;
      try {
        body = await readJsonBody(req);
      } catch (err: any) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
        return;
      }
      const reqFuel = Number(body.fuel ?? fuel);
      const reqMem = Number(body.maxMem ?? maxMem);

      if (urlPath === "/eval") {
        const env = eng.evalJs(String(body.code ?? ""), reqFuel, reqMem);
        evals += 1;
        tier0Evals += 1;
        totalFuel += env.fuelUsed ?? 0;
        sendJson(res, env.status === "completed" ? 200 : 422, env);
      } else if (urlPath === "/eval-hybrid") {
        const env = await evalHybrid(String(body.code ?? ""), reqFuel, reqMem);
        evals += 1;
        if (env.tier === 1) tier1Evals += 1;
        else tier0Evals += 1;
        if (env.aotCacheHit) aotCacheHits += 1;
        totalFuel += env.fuelUsed ?? 0;
        sendJson(res, env.status === "completed" ? 200 : 422, env);
      } else if (urlPath === "/batch") {
        const scripts: string[] = Array.isArray(body.scripts) ? body.scripts.map((s: unknown) => String(s)) : [];
        const hybrid = Boolean(body.hybrid);
        const results: any[] = [];
        let allOk = true;
        for (const s of scripts) {
          const env = hybrid ? await evalHybrid(s, reqFuel, reqMem) : eng.evalJs(s, reqFuel, reqMem);
          evals += 1;
          if ((env as any).tier === 1) tier1Evals += 1;
          else tier0Evals += 1;
          if ((env as any).aotCacheHit) aotCacheHits += 1;
          totalFuel += env.fuelUsed ?? 0;
          if (env.status !== "completed") allOk = false;
          results.push(env);
        }
        sendJson(res, allOk ? 200 : 422, { ok: allOk, count: results.length, results });
      } else if (urlPath === "/check") {
        const env = eng.checkJs(String(body.code ?? ""));
        sendJson(res, env.status === "completed" ? 200 : 422, env);
      } else if (urlPath === "/inspect") {
        const env = eng.inspectJs(String(body.code ?? ""));
        sendJson(res, env.status === "completed" ? 200 : 422, env);
      } else if (urlPath === "/dts") {
        const chk = eng.checkJs(String(body.code ?? ""));
        if (chk.status !== "completed") {
          sendJson(res, 422, chk);
        } else {
          const toolList: string[] = Array.isArray(chk.tools) ? chk.tools : [];
          sendJson(res, 200, { status: "completed", tools: toolList, dts: renderToolsDts(toolList) });
        }
      } else if (urlPath === "/explain") {
        const rep = explainCode(eng, String(body.code ?? ""));
        sendJson(res, rep.status === "completed" ? 200 : 422, rep);
      } else if (urlPath === "/profile") {
        const pCode = String(body.code ?? "");
        const pIters = Math.max(1, Math.min(50, Number(body.iters ?? 5)));
        const rep = explainCode(eng, pCode) as any;
        if (rep.status !== "completed") {
          sendJson(res, 422, rep);
        } else {
          const med = (xs: number[]) => {
            const s = [...xs].sort((a, b) => a - b);
            return s[Math.floor(s.length / 2)] ?? 0;
          };
          const tc0 = performance.now();
          const vmEnv = eng.evalJs(pCode, reqFuel, reqMem);
          const t0Cold = performance.now() - tc0;
          const t0s: number[] = [];
          if (vmEnv.status === "completed") {
            for (let k = 0; k < pIters; k++) {
              const s0 = performance.now();
              eng.evalJs(pCode, reqFuel, reqMem);
              t0s.push(performance.now() - s0);
            }
          }
          const t0Med = t0s.length > 0 ? med(t0s) : t0Cold;
          let tier1: any = { eligible: false, simd: false, wasmBytes: rep.wasmBytes ?? 0 };
          if (rep.hasMain) {
            const ac0 = performance.now();
            const aot = eng.aotCompileJs(pCode, "wasm");
            const { instance } = await WebAssembly.instantiate(Buffer.from(String(aot.wasmHex), "hex"));
            const compileMs = performance.now() - ac0;
            const mainFn = (instance.exports as Record<string, () => number>).__exo_main;
            const val = mainFn();
            const reps = 20;
            const t1s: number[] = [];
            for (let k = 0; k < pIters; k++) {
              const s1 = performance.now();
              for (let r = 0; r < reps; r++) mainFn();
              t1s.push((performance.now() - s1) / reps);
            }
            const t1Med = med(t1s);
            tier1 = {
              eligible: true,
              simd: Boolean(rep.mainSimd),
              wasmBytes: Number(aot.wasmBytes ?? 0),
              compileMs: Number(compileMs.toFixed(3)),
              medianMs: Number(t1Med.toFixed(5)),
              speedupVsTier0: t1Med > 0 ? Number((t0Med / t1Med).toFixed(2)) : undefined,
              value: Object.is(val, -0) ? 0 : val,
            };
          }
          sendJson(res, vmEnv.status === "completed" ? 200 : 422, {
            status: vmEnv.status,
            engine: mode,
            caps: "none",
            iters: pIters,
            value: vmEnv.value,
            tools: rep.tools,
            bytecode: rep.bytecode,
            tier0: {
              coldMs: Number(t0Cold.toFixed(3)),
              medianMs: Number(t0Med.toFixed(3)),
              fuelUsed: vmEnv.fuelUsed ?? 0,
              memBytes: vmEnv.memBytes ?? 0,
            },
            tier1,
          });
        }
      } else if (urlPath === "/aot") {
        const target: "wasm" | "llvm" = body.target === "llvm" ? "llvm" : "wasm";
        const env = eng.aotCompileJs(String(body.code ?? ""), target);
        sendJson(res, env.status === "completed" ? 200 : 422, env);
      } else if (urlPath === "/snapshot") {
        const resJson = typeof body.results === "string" ? body.results : JSON.stringify(body.results ?? []);
        const env = eng.snapshotJs(String(body.code ?? ""), resJson, reqFuel, reqMem);
        evals += 1;
        totalFuel += env.fuelUsed ?? 0;
        sendJson(res, env.status === "completed" || env.status === "suspended" ? 200 : 422, env);
      } else if (urlPath === "/resume") {
        const resJson = typeof body.results === "string" ? body.results : JSON.stringify(body.results ?? []);
        const env = eng.resumeJs(String(body.snapshot ?? ""), resJson, reqFuel, reqMem);
        evals += 1;
        totalFuel += env.fuelUsed ?? 0;
        sendJson(res, env.status === "completed" || env.status === "suspended" ? 200 : 422, env);
      } else if (urlPath === "/sessions") {
        const sid = `hs${mcpSessSeq++}`;
        const bytes = eng.sessionCreateJs(reqMem, JSON.stringify(body.metadata ?? null));
        mcpSessions.set(sid, bytes);
        sendJson(res, 200, { ok: true, sessionId: sid, bytes: bytes.length, version: 2 });
      } else if (urlPath === "/sessions/eval") {
        const sid = String(body.sessionId ?? "");
        const prev = mcpSessions.get(sid);
        if (!prev) {
          sendJson(res, 404, { ok: false, error: `Unknown session '${sid}'` });
        } else {
          const r = eng.sessionEvalJs(prev, String(body.code ?? ""), "", reqFuel, reqMem);
          if (r.stateBytes) mcpSessions.set(sid, r.stateBytes);
          evals += 1;
          totalFuel += r.envelope.fuelUsed ?? 0;
          sendJson(res, r.envelope.status === "completed" ? 200 : 422, { ...r.envelope, sessionId: sid });
        }
      } else if (urlPath === "/sessions/call") {
        const sid = String(body.sessionId ?? "");
        const prev = mcpSessions.get(sid);
        if (!prev) {
          sendJson(res, 404, { ok: false, error: `Unknown session '${sid}'` });
        } else {
          const r = eng.sessionCallJs(prev, String(body.fnName ?? ""), JSON.stringify(body.args ?? []), "", reqFuel, reqMem);
          if (r.stateBytes) mcpSessions.set(sid, r.stateBytes);
          evals += 1;
          totalFuel += r.envelope.fuelUsed ?? 0;
          sendJson(res, r.envelope.status === "completed" ? 200 : 422, { ...r.envelope, sessionId: sid });
        }
      } else if (urlPath === "/sessions/fork") {
        const sid = String(body.sessionId ?? "");
        const prev = mcpSessions.get(sid);
        if (!prev) {
          sendJson(res, 404, { ok: false, error: `Unknown session '${sid}'` });
        } else {
          const newSid = `hs${mcpSessSeq++}`;
          mcpSessions.set(newSid, new Uint8Array(prev));
          sendJson(res, 200, { ok: true, sessionId: newSid, parentSessionId: sid, bytes: prev.length });
        }
      } else if (urlPath === "/sessions/save") {
        const sid = String(body.sessionId ?? "");
        const prev = mcpSessions.get(sid);
        if (!prev) {
          sendJson(res, 404, { ok: false, error: `Unknown session '${sid}'` });
        } else {
          sendJson(res, 200, { ok: true, sessionId: sid, snapshotBase64: Buffer.from(prev).toString("base64"), bytes: prev.length });
        }
      } else if (urlPath === "/sessions/restore") {
        const raw = new Uint8Array(Buffer.from(String(body.snapshotBase64 ?? ""), "base64"));
        const vr = eng.sessionVerifyJs(raw);
        if (vr.status === "completed" && vr.ok) {
          const sid = `hs${mcpSessSeq++}`;
          mcpSessions.set(sid, raw);
          sendJson(res, 200, { ok: true, sessionId: sid, verify: vr });
        } else {
          sendJson(res, 422, vr);
        }
      } else {
        sendJson(res, 404, { ok: false, error: `Unknown endpoint '${urlPath}'` });
      }
    });

    const shutdown = () => {
      server.close(() => {
        eng.close();
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    await new Promise<void>((resolveListen) => {
      server.listen(port, host, () => {
        const addr = server.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        console.log(`EXOCOMP HTTP SERVE listening on http://${host}:${actualPort} (engine=${mode}, caps=none)`);
        resolveListen();
      });
    });
    // Keep event loop alive until SIGINT/SIGTERM
    await new Promise(() => {});
  } else if (cmd === "watch") {
    const file = args[1];
    if (!file) {
      console.error("Error: missing file argument. Usage: exocomp watch <file.ts> [--aot] [--json]");
      process.exit(2);
    }
    const targetPath = resolve(file);
    if (!existsSync(targetPath)) {
      console.error(`Error: file not found: ${targetPath}`);
      process.exit(2);
    }
    const eng = await loadExocompEngine(mode);
    const evalHybrid = createHybridEvaluator(eng);
    let runSeq = 0;
    const runOnce = async () => {
      runSeq += 1;
      const code = readFileSync(targetPath, "utf8");
      const t0 = performance.now();
      const env = useAot ? await evalHybrid(code, fuel, maxMem) : eng.evalJs(code, fuel, maxMem);
      const dt = performance.now() - t0;
      if (jsonOut) {
        console.log(JSON.stringify({ run: runSeq, file: targetPath, elapsedMs: Number(dt.toFixed(2)), ...env }));
      } else {
        console.log(`[watch #${runSeq} ${file}] ${formatHuman(env, dt)}`);
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watcher = watch(targetPath, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void runOnce();
      }, 60);
    });
    await runOnce();
    const shutdown = () => {
      if (timer) clearTimeout(timer);
      watcher.close();
      eng.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await new Promise(() => {});
  } else if (cmd === "init") {
    const dirArg = args[1] && !args[1].startsWith("-") ? args[1] : "exocomp-starter";
    const targetDir = resolve(dirArg);
    const force = args.includes("--force");
    mkdirSync(targetDir, { recursive: true });
    const files: Record<string, string> = {
      "agent.ts": `// Strict TypeScript AI Agent Code Mode script (zero ambient capabilities)
interface MetricRow {
  service: string;
  latencyMs: number;
}

const rows: MetricRow[] = [
  { service: "search", latencyMs: 12 },
  { service: "embed", latencyMs: 8 },
  { service: "rank", latencyMs: 15 },
];

const totalMs = rows.reduce((acc: number, r: MetricRow): number => acc + r.latencyMs, 0);
const avgMs = Math.round((totalMs / rows.length) * 100) / 100;
return { services: rows.length, totalMs, avgMs };
`,
      "kernel.ts": `// Native TypeScript SIMD kernels (compiled to 128-bit WASM SIMD by Exocomp Tier 1 AOT)
function dotF32(a: Float32Array, b: Float32Array, n: number): number {
  let acc: number = 0.0;
  for (let i: number = 0; i < n; i++) {
    acc += a[i] * b[i];
  }
  return acc;
}

function reluF32(y: Float32Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (y[i] < 0) y[i] = 0;
  }
  return n;
}

function isAscii(buf: Uint8Array, n: number): number {
  for (let i: number = 0; i < n; i++) {
    if (buf[i] > 127) return 0;
  }
  return 1;
}
`,
      "tools.d.ts": `// Ambient host tool declarations for Exocomp Code Mode (SPEC Section 5.2)
declare function fetchMetrics(service: string): Promise<{ latencyMs: number; ok: boolean }>;
declare function logSummary(message: string): Promise<boolean>;
`,
      "README.md": `# Exocomp Starter Project

Zero-capability native TypeScript sandbox & 128-bit WASM SIMD kernel starter.

## Quick Commands

\`\`\`bash
# 1. Static syntax, security & SPEC 5.2 tool manifest check
exocomp check agent.ts

# 2. Run in a zero-capability isolate (caps: none)
exocomp run agent.ts

# 3. Inspect Tier 1 WASM SIMD eligibility for vector kernels
exocomp explain kernel.ts

# 4. Compile TypeScript kernels directly to standalone 128-bit WASM SIMD
exocomp aot kernel.ts --out kernel.wasm

# 5. Benchmark Exocomp vs Node.js V8
exocomp bench agent.ts --compare-v8
\`\`\`
`,
    };
    const created: string[] = [];
    const skipped: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      const outPath = join(targetDir, name);
      if (existsSync(outPath) && !force) {
        skipped.push(name);
      } else {
        writeFileSync(outPath, content, "utf8");
        created.push(name);
      }
    }
    const payload = { status: "completed", dir: targetDir, created, skipped };
    if (jsonOut) {
      console.log(JSON.stringify(payload));
    } else {
      console.log(`INIT ${targetDir} · created=[${created.join(", ")}]${skipped.length ? ` · skipped=[${skipped.join(", ")}]` : ""}`);
      console.log(`  next: exocomp run ${join(dirArg, "agent.ts")}  &&  exocomp explain ${join(dirArg, "kernel.ts")}`);
    }
    process.exit(0);
  } else if (cmd === "completion") {
    const shell = (args[1] ?? "").toLowerCase();
    const subcommands = [
      "eval",
      "run",
      "check",
      "inspect",
      "bench",
      "aot",
      "diff",
      "repl",
      "watch",
      "test",
      "trace",
      "explain",
      "profile",
      "snapshot",
      "resume",
      "dts",
      "init",
      "serve",
      "doctor",
      "completion",
    ];
    const flags = [
      "--fuel",
      "--max-mem",
      "--iters",
      "--compare-v8",
      "--force",
      "--filter",
      "--fail-fast",
      "--target",
      "--bench",
      "--results",
      "--port",
      "--host",
      "--cors",
      "--token",
      "--out",
      "--engine",
      "--aot",
      "--json",
      "--stdio",
      "--mcp",
      "--help",
      "--version",
    ];
    if (shell === "bash") {
      console.log(`# exocomp bash completion
_exocomp_completions() {
  local cur prev cmds flags
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmds="${subcommands.join(" ")}"
  flags="${flags.join(" ")}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "\${cmds} --stdio --mcp --help --version" -- "\${cur}") )
    return 0
  fi
  case "\${prev}" in
    completion)
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "\${cur}") )
      return 0
      ;;
    --engine)
      COMPREPLY=( $(compgen -W "fast safe" -- "\${cur}") )
      return 0
      ;;
    --target)
      COMPREPLY=( $(compgen -W "wasm jit aot llvm tpde" -- "\${cur}") )
      return 0
      ;;
  esac
  if [[ "\${cur}" == -* ]]; then
    COMPREPLY=( $(compgen -W "\${flags}" -- "\${cur}") )
  else
    COMPREPLY=( $(compgen -f -- "\${cur}") )
  fi
}
complete -F _exocomp_completions exocomp`);
      process.exit(0);
    } else if (shell === "zsh") {
      console.log(`#compdef exocomp
_exocomp() {
  local -a commands flags
  commands=(
    'eval:Evaluate TypeScript or JavaScript directly'
    'run:Execute a .ts or .js file directly'
    'check:Static syntax, security, verifier & tool manifest check'
    'inspect:Inspect verified bytecode, Type Sidecar & tool manifest'
    'bench:Run warmup + N-iter microbenchmark'
    'aot:Phase 5 TS-guided AOT compile to .wasm or .ll'
    'diff:Differential parity check against Node.js V8'
    'repl:Interactive strict-TS/JS REPL'
    'watch:Live file-watch strict-TS runner'
    'test:Run .ts/.js scripts in zero-cap isolates'
    'trace:Execution telemetry & Tier 1 AOT advisor'
    'explain:Explain Tier 1 AOT/SIMD eligibility vs Tier 0 fallback'
    'snapshot:Run to tool suspension & write .exoc snapshot'
    'resume:Verify SHA-256 & resume suspended .exoc snapshot'
    'dts:Generate ambient host tools .d.ts'
    'init:Scaffold a zero-dep TypeScript Code Mode + SIMD starter'
    'serve:Local HTTP JSON Code Mode sandbox server'
    'doctor:Verify runtime, security gate, NFA & WASM AOT'
    'completion:Print shell tab-completion script'
  )
  flags=(
    '--fuel[Deterministic fuel budget]:number:'
    '--max-mem[Hard isolate memory cap in bytes]:bytes:'
    '--iters[Benchmark iterations]:number:'
    '--compare-v8[Compare against Node.js V8]'
    '--force[Overwrite existing starter files]'
    '--filter[Run only matching filenames in test]:pattern:'
    '--fail-fast[Stop on first failure in test]'
    '--target[Backend target]:target:(wasm jit aot llvm tpde)'
    '--run[Compile and run natively for --target aot]'
    '--bench[Run Tier 0 vs Tier 1 AOT benchmark]'
    '--results[JSON array of host tool results]:json:'
    '--port[HTTP port for serve]:port:'
    '--host[HTTP bind host for serve]:host:'
    '--cors[Enable CORS headers on serve]'
    '--token[Require Bearer token on serve]:secret:'
    '--out[Write binary output to disk]:file:_files'
    '--engine[Select WASM engine]:engine:(fast safe)'
    '--aot[Enable hybrid Tier 1 WASM AOT]'
    '--json[Emit compact JSON envelope]'
    '--stdio[Persistent NDJSON Code Mode protocol]'
    '--mcp[Model Context Protocol JSON-RPC 2.0 server]'
    '--help[Show help]'
    '--version[Show version]'
  )
  _arguments -C '1: :->cmd' '*: :->args'
  case $state in
    cmd) _describe 'command' commands ;;
    args)
      if [[ $words[2] == completion ]]; then
        _values 'shell' bash zsh fish
      else
        _arguments $flags '*:file:_files'
      fi
      ;;
  esac
}
compdef _exocomp exocomp`);
      process.exit(0);
    } else if (shell === "fish") {
      const lines = [
        "# exocomp fish completion",
        ...subcommands.map((c) => `complete -c exocomp -n "__fish_use_subcommand" -a "${c}"`),
        `complete -c exocomp -n "__fish_seen_subcommand_from completion" -a "bash zsh fish"`,
        `complete -c exocomp -l engine -xa "fast safe"`,
        `complete -c exocomp -l target -xa "wasm jit aot llvm tpde"`,
        `complete -c exocomp -l run -d "Compile and run natively for --target aot"`,
        `complete -c exocomp -l fuel -r -d "Deterministic fuel budget"`,
        `complete -c exocomp -l max-mem -r -d "Hard isolate memory cap in bytes"`,
        `complete -c exocomp -l iters -r -d "Benchmark iterations"`,
        `complete -c exocomp -l compare-v8 -d "Compare against Node.js V8"`,
        `complete -c exocomp -l force -d "Overwrite existing starter files"`,
        `complete -c exocomp -l filter -r -d "Filter test filenames"`,
        `complete -c exocomp -l fail-fast -d "Stop on first test failure"`,
        `complete -c exocomp -l bench -d "Benchmark Tier 0 vs Tier 1 AOT"`,
        `complete -c exocomp -l cors -d "Enable CORS on serve"`,
        `complete -c exocomp -l token -r -d "Bearer auth token for serve"`,
        `complete -c exocomp -l aot -d "Enable hybrid Tier 1 WASM AOT"`,
        `complete -c exocomp -l json -d "Emit compact JSON envelope"`,
        `complete -c exocomp -l stdio -d "Persistent NDJSON Code Mode protocol"`,
        `complete -c exocomp -l mcp -d "MCP JSON-RPC 2.0 stdio server"`,
        `complete -c exocomp -s h -l help -d "Show help"`,
        `complete -c exocomp -s v -l version -d "Show version"`,
      ];
      console.log(lines.join("\n"));
      process.exit(0);
    } else {
      console.error("Error: specify a shell ('bash', 'zsh', or 'fish'). Usage: exocomp completion bash|zsh|fish");
      process.exit(2);
    }
  } else {
    console.error(`Unknown command '${cmd}'. Run 'exocomp --help' for usage.`);
    process.exit(2);
  }
}
