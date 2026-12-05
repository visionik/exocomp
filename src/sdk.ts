/**
 * Exocomp Embedding SDK — Zero-Capability Native-TypeScript Code Mode Runtime.
 *
 * Usage:
 *   import { createExocompSandbox } from "exocomp";
 *   const sb = await createExocompSandbox();
 *   const res = sb.eval("const x: number = 21; return x * 2;");
 *   const agent = await sb.runAgent(code, { "kv.get": async (k) => 21 });
 *   sb.close();
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { explainCode, loadExocompEngine, renderToolsDts, type ExocompEnvelope } from "../bin/exocomp.ts";
import {
  Host,
  HostFailure,
  SuspendError,
  checkValueDepth,
  resolveHostTool,
  type HostCallContext,
  type HostDurableFnSpec,
  type HostFnSpec,
  type HostToolMap,
  type ObserveOutcome,
} from "./host.ts";

export {
  Host,
  HostFailure,
  SuspendError,
  type HostCallContext,
  type HostCallable,
  type HostDurableFnSpec,
  type HostEntry,
  type HostFnOptions,
  type HostFnSpec,
  type HostMissingResult,
  type HostNamespaceOptions,
  type HostNamespaceSpec,
  type HostObserveHooks,
  type HostObservedSpec,
  type HostToolMap,
  type ObserveOutcome,
} from "./host.ts";

const SDK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface ExocompNapiAddon {
  evalAuto(code: string, toolsJson: string, fuel: number, maxMem: number, mode: string): string;
  sessCreate(maxMem: number, metaJson: string): number;
  sessEvalSlice(sid: number, code: string, toolsJson: string, fuel: number, sliceFuel: number, maxMem: number): string;
  sessCallSlice(sid: number, fnName: string, argsJson: string, toolsJson: string, fuel: number, sliceFuel: number, maxMem: number): string;
  sessResume(sid: number, toolsJson: string, fuel: number, sliceFuel: number, maxMem: number): string;
  sessSave(sid: number): Uint8Array;
  sessRestore(bytes: Uint8Array, maxMem: number): string;
  sessFork(sid: number): string;
  sessVerify(bytes: Uint8Array): string;
  sessClose(sid: number): boolean;
}

let cachedNapi: ExocompNapiAddon | null | undefined;
function tryLoadNapiAddon(): ExocompNapiAddon | null {
  if (cachedNapi !== undefined) return cachedNapi;
  if (process.env.EXOCOMP_DISABLE_NAPI === "1") {
    cachedNapi = null;
    return null;
  }
  const addonPath = resolve(SDK_ROOT, "native/napi/exocomp.node");
  if (!existsSync(addonPath)) {
    cachedNapi = null;
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    cachedNapi = req(addonPath) as ExocompNapiAddon;
  } catch {
    cachedNapi = null;
  }
  return cachedNapi;
}

/** Persistent warm `exocomp-native` daemon — prefers zero-IPC in-process N-API addon (`exocomp.node`), falls back to `--stdio`. */
class NativeJitDaemon {
  private readonly binPath: string;
  private readonly napi: ExocompNapiAddon | null;
  private proc: ChildProcess | null = null;
  private queue: Array<{ resolve: (v: ExocompEnvelope) => void; reject: (e: Error) => void }> = [];
  private closed = false;

  constructor(binPath: string) {
    this.binPath = binPath;
    const defaultNative = resolve(SDK_ROOT, "native/jit/exocomp-native");
    this.napi = resolve(binPath) === defaultNative ? tryLoadNapiAddon() : null;
  }

  private ensureStarted(): ChildProcess {
    if (this.closed) throw new Error("NativeJitDaemon is closed");
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    const child = spawn(this.binPath, ["--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const next = this.queue.shift();
      if (!next) return;
      try {
        next.resolve(JSON.parse(line));
      } catch (err: any) {
        next.reject(new Error(`Invalid JSON from exocomp-native: ${err?.message ?? err}`));
      }
    });
    const failAll = (msg: string) => {
      if (this.proc === child) this.proc = null;
      rl.close();
      while (this.queue.length > 0) {
        this.queue.shift()!.reject(new Error(msg));
      }
    };
    child.on("error", (err) => failAll(`exocomp-native spawn error: ${err.message}`));
    child.on("exit", (code) => failAll(`exocomp-native exited unexpectedly (code=${code})`));
    this.proc = child;
    return child;
  }

  eval(code: string, opts: { mode: string; strictMath: boolean; iters: number; warmup: number; fuel: number; maxMem: number; maxDepth: number }): Promise<ExocompEnvelope> {
    if (this.napi && !opts.strictMath && opts.iters === 1 && opts.warmup === 0 && opts.maxDepth === 512) {
      const t0 = performance.now();
      const raw = this.napi.evalAuto(code, "", opts.fuel, opts.maxMem, opts.mode);
      const env = JSON.parse(raw) as any;
      if (typeof env.runUs !== "number") env.runUs = (performance.now() - t0) * 1000;
      if (!env.backend) env.backend = "dyn-native";
      return Promise.resolve(env);
    }
    const child = this.ensureStarted();
    const payload = Buffer.from(code, "utf8");
    const hdr = `EVALX ${opts.mode} ${opts.strictMath ? 1 : 0} ${opts.iters} ${opts.warmup} ${opts.fuel} ${opts.maxMem} ${opts.maxDepth} ${payload.length}\n`;
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      child.stdin!.write(hdr);
      if (payload.length > 0) child.stdin!.write(payload);
    });
  }

  evalWithTools(code: string, toolResultsJson: string, opts: { fuel: number; maxMem: number }): Promise<ExocompEnvelope> {
    if (this.napi) {
      const t0 = performance.now();
      const raw = this.napi.evalAuto(code, toolResultsJson, opts.fuel, opts.maxMem, "dyn");
      const env = JSON.parse(raw) as any;
      env.runUs = (performance.now() - t0) * 1000;
      if (!env.backend) env.backend = "dyn-native";
      return Promise.resolve(env);
    }
    const child = this.ensureStarted();
    const cBuf = Buffer.from(code, "utf8");
    const tBuf = Buffer.from(toolResultsJson, "utf8");
    const hdr = `EVALT ${opts.fuel} ${opts.maxMem} ${cBuf.length} ${tBuf.length}\n`;
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      child.stdin!.write(hdr);
      if (cBuf.length > 0) child.stdin!.write(cBuf);
      if (tBuf.length > 0) child.stdin!.write(tBuf);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const child = this.proc;
    this.proc = null;
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(new Error("ExocompSandbox closed"));
    }
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.stdin?.write("QUIT\n");
        child.stdin?.end();
      } catch {}
      child.kill();
    }
  }
}

export type { ExocompEnvelope };

export interface SandboxOptions {
  engine?: "fast" | "safe";
  defaultFuel?: number;
  defaultMaxMem?: number;
}

export interface EvalOptions {
  fuel?: number;
  maxMem?: number;
}

export interface AgentRunOptions extends EvalOptions {
  /** Maximum suspend/resume turns before aborting (default: 16). */
  maxTurns?: number;
  /** If true (default), verify SPEC 5.2 static tool manifest against `handlers` before executing. */
  enforceStaticManifest?: boolean;
  /** Optional cooperative AbortSignal to cancel the agent before/between turns or slow tool calls. */
  signal?: AbortSignal;
  /** Optional wall-clock timeout in milliseconds for the multi-turn agent run. */
  timeoutMs?: number;
  /** Optional per-tool-call timeout in milliseconds (rejects that tool call cleanly if exceeded). */
  toolTimeoutMs?: number;
  /** Optional number of retries on failed/timed-out host tool calls (default: 0). */
  toolRetries?: number;
  /** Optional delay in milliseconds between tool call retries (default: 0). */
  retryDelayMs?: number;
  /** Optional lifecycle hook invoked for every host tool call dispatched by the agent. */
  onToolCall?: (event: { id: number; name: string; args: unknown[]; turn: number }) => void;
  /** Optional lifecycle hook invoked after each suspend/resume turn completes. */
  onTurn?: (event: { turn: number; toolCalls: number; snapshot?: string; elapsedMs: number }) => void;
}

export type ToolHandler = (...args: any[]) => unknown | Promise<unknown>;

export interface ToolTraceEntry {
  turn: number;
  id: number;
  name: string;
  args: unknown[];
  ok: boolean;
  durationMs: number;
  attempts: number;
  error?: string;
}

export interface AgentRunResult {
  status: "completed" | "faulted" | "rejected" | "suspended" | "aborted";
  value?: unknown;
  kind?: string;
  message?: string;
  hint?: string;
  turns: number;
  toolCalls: number;
  totalFuel: number;
  snapshots: string[];
  toolTrace: ToolTraceEntry[];
  deniedTools?: string[];
}

export interface WasmAotInstance {
  exports: Record<string, (...args: number[]) => number>;
  memory?: WebAssembly.Memory;
  wasmBytes: Uint8Array;
  exported: Array<{ name: string; params: number; locals: number; usesMemory?: boolean; simd?: boolean }>;
  skipped: Array<{ name: string; reason: string }>;
  /** Bump-allocate a 16-byte-aligned Float64Array in WASM linear memory (auto-grows pages). */
  allocFloat64(data: ArrayLike<number>): { ptr: number; view: Float64Array };
  /** Bump-allocate a 16-byte-aligned Float32Array in WASM linear memory (auto-grows pages). */
  allocFloat32(data: ArrayLike<number>): { ptr: number; view: Float32Array };
  /** Bump-allocate a 16-byte-aligned Int32Array in WASM linear memory (auto-grows pages). */
  allocInt32(data: ArrayLike<number>): { ptr: number; view: Int32Array };
  /** Bump-allocate a 16-byte-aligned Uint8Array in WASM linear memory (auto-grows pages). */
  allocUint8(data: ArrayLike<number>): { ptr: number; view: Uint8Array };
  /** Reset the linear-memory bump allocator back to byte offset 0. */
  resetAlloc(): void;
}

export type KernelArg =
  | number
  | Float64Array
  | Float32Array
  | Int32Array
  | Uint32Array
  | Int16Array
  | Uint16Array
  | Int8Array
  | Uint8Array;

export interface ExojCompileOptions {
  arch?: "native" | "x64-sse2" | "x64-avx" | "x64-avx2" | "arm64";
  strictMath?: boolean;
}

export interface ExojCompileResult {
  ok: boolean;
  target?: string;
  arch?: string;
  entryOffset?: number;
  codeBytes?: number;
  staticMemBytes?: number;
  exojBytes?: number;
  exojHex?: string;
  bytes?: Uint8Array;
  error?: string;
}

export interface NativeJitEvalOptions extends EvalOptions {
  mode?: "auto" | "jit" | "jit-sse2" | "jit-avx" | "jit-avx2" | "dyn";
  strictMath?: boolean;
  iters?: number;
  warmup?: number;
  maxDepth?: number;
}

export interface CompiledKernel extends WasmAotInstance {
  /** Auto-marshaled JS functions accepting native TypedArrays & numbers (zero-copy for WASM-backed views). */
  fns: Record<string, (...args: KernelArg[]) => number>;
  /** Call an exported kernel function by name with native TypedArrays or numbers. */
  call(name: string, ...args: KernelArg[]): number;
}

export interface HybridEvalResult extends ExocompEnvelope {
  tier: 0 | 1;
  aotBytes?: number;
  aotCacheHit?: boolean;
}

export interface SandboxStats {
  totalEvals: number;
  tier0Evals: number;
  tier1Evals: number;
  aotCacheHits: number;
  aotCacheSize: number;
  totalFuel: number;
}

export interface ProfileResult {
  status: string;
  engine: "fast" | "safe";
  caps: "none";
  iters: number;
  value?: unknown;
  tools: string[];
  bytecode: { fnCount: number; codeCount: number; icCount: number; typeAnnotations: number };
  tier0: { coldMs: number; medianMs: number; fuelUsed: number; memBytes: number };
  tier1: {
    eligible: boolean;
    simd: boolean;
    wasmBytes: number;
    compileMs?: number;
    medianMs?: number;
    speedupVsTier0?: number;
    value?: number;
  };
  kind?: string;
  message?: string;
}

export interface ExocompSandbox {
  readonly mode: "fast" | "safe";
  readonly cacheHit: boolean;
  readonly wasmBytes: number;
  eval(code: string, opts?: EvalOptions): ExocompEnvelope;
  evalHybrid(code: string, opts?: EvalOptions): Promise<HybridEvalResult>;
  evalBatch(scripts: string[], opts?: EvalOptions & { hybrid?: boolean }): Promise<Array<ExocompEnvelope | HybridEvalResult>>;
  stats(): SandboxStats;
  check(code: string): ExocompEnvelope;
  /** Generate ambient `declare const tools` TypeScript declarations from SPEC 5.2 static tool discovery. */
  dts(code: string): { status: string; tools: string[]; dts: string; kind?: string; message?: string };
  /** Explain Tier 1 WASM AOT/SIMD eligibility vs Tier 0 VM fallback with actionable hints. */
  explain(code: string): any;
  /** Profile a TS/JS script across Tier 0 VM (fuel, memory, timing) and Tier 1 WASM AOT + 128-bit SIMD. */
  profile(code: string, opts?: EvalOptions & { iters?: number }): Promise<ProfileResult>;
  inspect(code: string): any;
  aot(code: string, target?: "wasm" | "llvm"): any;
  instantiateWasmAot(code: string): Promise<WasmAotInstance>;
  /** Compile a TypeScript numeric/SIMD kernel and wrap exports with automatic TypedArray marshaling. */
  compileKernel(code: string): Promise<CompiledKernel>;
  snapshot(code: string, results?: unknown[], opts?: EvalOptions): any;
  resume(snapshotHex: string, results?: unknown[], opts?: EvalOptions): any;
  runAgent(code: string, handlers: Record<string, ToolHandler>, opts?: AgentRunOptions): Promise<AgentRunResult>;
  /** Run an async agent/tool script on the warm standalone `exocomp-native` daemon (falling back to `runAgent`). */
  runAgentNative(code: string, handlers: Record<string, ToolHandler>, opts?: AgentRunOptions): Promise<AgentRunResult>;
  /** Compile strict TS/JS into a signed `EXOJ` native machine-code binary via the Pure-Verin JIT. */
  compileExoj(code: string, opts?: ExojCompileOptions): ExojCompileResult;
  /** Evaluate via standalone Pure-Verin native binary (`native/jit/exocomp-native`), falling back to `evalHybrid`. */
  evalNativeJit(code: string, opts?: NativeJitEvalOptions): Promise<ExocompEnvelope>;
  /** Create a stateful Code Mode REPL session backed by EXOC v2 binary snapshots. */
  createSession(opts?: ExocompSessionOptions): ExocompSession;
  /** Restore a stateful Code Mode REPL session from EXOC v2 binary bytes (or durable bundle). */
  restoreSession(bytes: Uint8Array, opts?: ExocompSessionOptions): ExocompSession;
  close(): void;
}

/** Create a zero-capability (`caps: none`) Exocomp sandbox instance. */
export async function createExocompSandbox(options: SandboxOptions = {}): Promise<ExocompSandbox> {
  const mode = options.engine ?? "fast";
  const defaultFuel = options.defaultFuel ?? 100_000;
  const defaultMaxMem = options.defaultMaxMem ?? 4 * 1024 * 1024;
  const eng = await loadExocompEngine(mode);
  type CachedHybridEntry =
    | { kind: "tier1"; mainFn: () => number; aotBytes: number }
    | { kind: "rejected"; envelope: ExocompEnvelope }
    | { kind: "tier0" };
  const hybridCache = new Map<string, CachedHybridEntry>();
  const HYBRID_CACHE_MAX = 64;
  let totalEvals = 0;
  let tier0Evals = 0;
  let tier1Evals = 0;
  let aotCacheHits = 0;
  let cumulativeFuel = 0;
  let closed = false;
  let nativeDaemon: NativeJitDaemon | null = null;

  function cacheHybridPut(key: string, entry: CachedHybridEntry) {
    if (hybridCache.size >= HYBRID_CACHE_MAX) {
      const oldest = hybridCache.keys().next().value;
      if (oldest !== undefined) hybridCache.delete(oldest);
    }
    hybridCache.set(key, entry);
  }

  function normAotNum(raw: number): unknown {
    return Number.isNaN(raw)
      ? { __exo: "NaN" }
      : raw === Infinity
        ? { __exo: "Infinity" }
        : raw === -Infinity
          ? { __exo: "-Infinity" }
          : Object.is(raw, -0)
            ? 0
            : raw;
  }

  const sandbox: ExocompSandbox = {
    mode: eng.mode,
    cacheHit: eng.cacheHit,
    wasmBytes: eng.wasmBytes,

    eval(code: string, opts?: EvalOptions): ExocompEnvelope {
      const env = eng.evalJs(code, opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
      totalEvals += 1;
      tier0Evals += 1;
      cumulativeFuel += env.fuelUsed ?? 0;
      return env;
    },

    async evalHybrid(code: string, opts?: EvalOptions): Promise<HybridEvalResult> {
      const cached = hybridCache.get(code);
      if (cached) {
        aotCacheHits += 1;
        totalEvals += 1;
        if (cached.kind === "tier1") {
          tier1Evals += 1;
          return {
            status: "completed",
            value: normAotNum(cached.mainFn()),
            fuelUsed: 0,
            memBytes: 0,
            tier: 1,
            aotBytes: cached.aotBytes,
            aotCacheHit: true,
          };
        }
        tier0Evals += 1;
        if (cached.kind === "rejected") {
          return { ...cached.envelope, tier: 0, aotCacheHit: true };
        }
        const env = eng.evalJs(code, opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
        cumulativeFuel += env.fuelUsed ?? 0;
        return { ...env, tier: 0, aotCacheHit: true };
      }

      totalEvals += 1;
      const aot = eng.aotCompileJs(code, "wasm");
      if (aot.status === "rejected") {
        tier0Evals += 1;
        cacheHybridPut(code, { kind: "rejected", envelope: aot });
        return { ...aot, tier: 0, aotCacheHit: false };
      }
      if (aot.status === "completed" && aot.hasMain && typeof aot.wasmHex === "string") {
        const bytes = new Uint8Array(Buffer.from(aot.wasmHex, "hex"));
        const { instance } = await WebAssembly.instantiate(bytes);
        const mainFn = (instance.exports as Record<string, unknown>).__exo_main as (() => number) | undefined;
        if (typeof mainFn === "function") {
          tier1Evals += 1;
          cacheHybridPut(code, { kind: "tier1", mainFn, aotBytes: bytes.length });
          return {
            status: "completed",
            value: normAotNum(mainFn()),
            fuelUsed: 0,
            memBytes: 0,
            tier: 1,
            aotBytes: bytes.length,
            aotCacheHit: false,
          };
        }
      }
      tier0Evals += 1;
      cacheHybridPut(code, { kind: "tier0" });
      const env = eng.evalJs(code, opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
      cumulativeFuel += env.fuelUsed ?? 0;
      return { ...env, tier: 0, aotCacheHit: false };
    },

    async evalBatch(
      scripts: string[],
      opts?: EvalOptions & { hybrid?: boolean },
    ): Promise<Array<ExocompEnvelope | HybridEvalResult>> {
      const out: Array<ExocompEnvelope | HybridEvalResult> = [];
      for (const s of scripts) {
        out.push(opts?.hybrid ? await sandbox.evalHybrid(s, opts) : sandbox.eval(s, opts));
      }
      return out;
    },

    stats(): SandboxStats {
      return {
        totalEvals,
        tier0Evals,
        tier1Evals,
        aotCacheHits,
        aotCacheSize: hybridCache.size,
        totalFuel: cumulativeFuel,
      };
    },

    check(code: string): ExocompEnvelope {
      return eng.checkJs(code);
    },

    dts(code: string): { status: string; tools: string[]; dts: string; kind?: string; message?: string } {
      const chk = eng.checkJs(code);
      if (chk.status !== "completed") {
        return { status: chk.status, tools: [], dts: "", kind: chk.kind, message: chk.message };
      }
      const tools = Array.isArray(chk.tools) ? chk.tools : [];
      return { status: "completed", tools, dts: renderToolsDts(tools) };
    },

    explain(code: string): any {
      return explainCode(eng, code);
    },

    async profile(code: string, opts?: EvalOptions & { iters?: number }): Promise<ProfileResult> {
      const pIters = Math.max(1, Math.min(50, Math.floor(opts?.iters ?? 5)));
      const pFuel = opts?.fuel ?? defaultFuel;
      const pMem = opts?.maxMem ?? defaultMaxMem;
      const rep = explainCode(eng, code) as any;
      if (rep.status !== "completed") {
        return {
          status: rep.status,
          engine: eng.mode,
          caps: "none",
          iters: pIters,
          tools: [],
          bytecode: { fnCount: 0, codeCount: 0, icCount: 0, typeAnnotations: 0 },
          tier0: { coldMs: 0, medianMs: 0, fuelUsed: 0, memBytes: 0 },
          tier1: { eligible: false, simd: false, wasmBytes: 0 },
          kind: rep.kind,
          message: rep.message,
        };
      }
      const med = (xs: number[]): number => {
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)] ?? 0;
      };
      const tc0 = performance.now();
      const vmEnv = eng.evalJs(code, pFuel, pMem);
      const t0Cold = performance.now() - tc0;
      const t0s: number[] = [];
      if (vmEnv.status === "completed") {
        for (let k = 0; k < pIters; k++) {
          const s0 = performance.now();
          eng.evalJs(code, pFuel, pMem);
          t0s.push(performance.now() - s0);
        }
      }
      const t0Med = t0s.length > 0 ? med(t0s) : t0Cold;
      let tier1: ProfileResult["tier1"] = { eligible: false, simd: false, wasmBytes: rep.wasmBytes ?? 0 };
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
          value: normAotNum(val),
        };
      }
      return {
        status: vmEnv.status,
        engine: eng.mode,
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
    },

    inspect(code: string): any {
      return eng.inspectJs(code);
    },

    aot(code: string, target: "wasm" | "llvm" = "wasm"): any {
      return eng.aotCompileJs(code, target);
    },

    async instantiateWasmAot(code: string): Promise<WasmAotInstance> {
      const k = await sandbox.compileKernel(code);
      return {
        exports: k.exports,
        memory: k.memory,
        wasmBytes: k.wasmBytes,
        exported: k.exported,
        skipped: k.skipped,
        allocFloat64: k.allocFloat64,
        allocFloat32: k.allocFloat32,
        allocInt32: k.allocInt32,
        allocUint8: k.allocUint8,
        resetAlloc: k.resetAlloc,
      };
    },

    async compileKernel(code: string): Promise<CompiledKernel> {
      const out = eng.aotCompileJs(code, "wasm");
      if (out.status !== "completed" || typeof out.wasmHex !== "string") {
        throw new Error(`Exocomp AOT failed [${out.kind ?? "Error"}]: ${out.message ?? "unknown error"}`);
      }
      const bytes = new Uint8Array(Buffer.from(out.wasmHex, "hex"));
      const { instance } = await WebAssembly.instantiate(bytes);
      const rawExp = instance.exports as Record<string, unknown>;
      const fnsRaw: Record<string, (...args: number[]) => number> = {};
      let memory: WebAssembly.Memory | undefined;
      for (const [k, v] of Object.entries(rawExp)) {
        if (v instanceof WebAssembly.Memory) memory = v;
        else if (typeof v === "function") fnsRaw[k] = v as (...args: number[]) => number;
      }
      let bumpPtr = 0;
      const ensureCapacity = (needed: number) => {
        if (!memory) throw new Error("This WASM AOT module does not export linear memory");
        if (needed > memory.buffer.byteLength) {
          memory.grow(Math.ceil((needed - memory.buffer.byteLength) / 65536));
        }
      };
      const reserveBytes = (byteLen: number): number => {
        const aligned = (bumpPtr + 15) & ~15;
        const needed = aligned + byteLen;
        ensureCapacity(needed);
        bumpPtr = needed;
        return aligned;
      };

      const wrapped: Record<string, (...args: KernelArg[]) => number> = {};
      for (const [name, rawFn] of Object.entries(fnsRaw)) {
        wrapped[name] = (...args: KernelArg[]): number => {
          let hasTypedArr = false;
          for (let i = 0; i < args.length; i++) {
            if (typeof args[i] !== "number") {
              hasTypedArr = true;
              break;
            }
          }
          if (!hasTypedArr) return rawFn(...(args as number[]));
          if (!memory) throw new Error(`Kernel '${name}' received a TypedArray but WASM module exports no memory`);

          const wasmArgs: number[] = new Array(args.length);
          let needExternalBytes = 0;
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (typeof a === "number") {
              wasmArgs[i] = a;
            } else if (a.buffer === memory.buffer) {
              wasmArgs[i] = a.byteOffset;
            } else {
              needExternalBytes += (a.byteLength + 15) & ~15;
            }
          }
          if (needExternalBytes === 0) return rawFn(...wasmArgs);

          const savedBump = bumpPtr;
          try {
            ensureCapacity(((bumpPtr + 15) & ~15) + needExternalBytes);
            const copied: Array<{ src: ArrayBufferView; ptr: number }> = [];
            const seen = new Map<ArrayBufferView, number>();
            for (let i = 0; i < args.length; i++) {
              const a = args[i];
              if (typeof a !== "number" && a.buffer !== memory.buffer) {
                const prev = seen.get(a);
                if (prev !== undefined) {
                  wasmArgs[i] = prev;
                } else {
                  const ptr = reserveBytes(a.byteLength);
                  new Uint8Array(memory.buffer, ptr, a.byteLength).set(
                    new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
                  );
                  wasmArgs[i] = ptr;
                  seen.set(a, ptr);
                  copied.push({ src: a, ptr });
                }
              }
            }
            const res = rawFn(...wasmArgs);
            for (const c of copied) {
              new Uint8Array(c.src.buffer, c.src.byteOffset, c.src.byteLength).set(
                new Uint8Array(memory.buffer, c.ptr, c.src.byteLength),
              );
            }
            return res;
          } finally {
            bumpPtr = savedBump;
          }
        };
      }

      return {
        exports: fnsRaw,
        fns: wrapped,
        call(name: string, ...args: KernelArg[]): number {
          const fn = wrapped[name];
          if (!fn) throw new Error(`Unknown exported kernel function '${name}'`);
          return fn(...args);
        },
        memory,
        wasmBytes: bytes,
        exported: out.exported ?? [],
        skipped: out.skipped ?? [],
        allocFloat64(data: ArrayLike<number>) {
          const ptr = reserveBytes(data.length * 8);
          const view = new Float64Array(memory!.buffer, ptr, data.length);
          view.set(data);
          return { ptr, view };
        },
        allocFloat32(data: ArrayLike<number>) {
          const ptr = reserveBytes(data.length * 4);
          const view = new Float32Array(memory!.buffer, ptr, data.length);
          view.set(data);
          return { ptr, view };
        },
        allocInt32(data: ArrayLike<number>) {
          const ptr = reserveBytes(data.length * 4);
          const view = new Int32Array(memory!.buffer, ptr, data.length);
          view.set(data);
          return { ptr, view };
        },
        allocUint8(data: ArrayLike<number>) {
          const ptr = reserveBytes(data.length);
          const view = new Uint8Array(memory!.buffer, ptr, data.length);
          view.set(data);
          return { ptr, view };
        },
        resetAlloc() {
          bumpPtr = 0;
        },
      };
    },

    snapshot(code: string, results: unknown[] = [], opts?: EvalOptions): any {
      return eng.snapshotJs(code, JSON.stringify(results), opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
    },

    resume(snapshotHex: string, results: unknown[] = [], opts?: EvalOptions): any {
      return eng.resumeJs(snapshotHex, JSON.stringify(results), opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
    },

    async runAgent(
      code: string,
      handlers: Record<string, ToolHandler>,
      opts?: AgentRunOptions,
    ): Promise<AgentRunResult> {
      const fuel = opts?.fuel ?? defaultFuel;
      const maxMem = opts?.maxMem ?? defaultMaxMem;
      const maxTurns = opts?.maxTurns ?? 16;
      const enforceStaticManifest = opts?.enforceStaticManifest ?? true;

      // SPEC Section 5.2 pre-execution static capability audit
      const checkEnv = eng.checkJs(code);
      if (checkEnv.status !== "completed") {
        return {
          status: checkEnv.status,
          kind: checkEnv.kind,
          message: checkEnv.message,
          hint: checkEnv.hint,
          turns: 0,
          toolCalls: 0,
          totalFuel: 0,
          snapshots: [],
          toolTrace: [],
        };
      }
      if (enforceStaticManifest && Array.isArray(checkEnv.tools)) {
        const denied = checkEnv.tools.filter((t) => !(t in handlers));
        if (denied.length > 0) {
          return {
            status: "rejected",
            kind: "UnauthorizedTool",
            message: `Script requests unauthorized host tool(s): ${denied.join(", ")}`,
            hint: "Only invoke tools declared in the host capability manifest.",
            turns: 0,
            toolCalls: 0,
            totalFuel: 0,
            snapshots: [],
            toolTrace: [],
            deniedTools: denied,
          };
        }
      }

      let turns = 0;
      let toolCalls = 0;
      let totalFuel = 0;
      const snapshots: string[] = [];
      const toolTrace: ToolTraceEntry[] = [];
      const maxRetries = Math.max(0, Math.floor(opts?.toolRetries ?? 0));
      const retryDelayMs = Math.max(0, Math.floor(opts?.retryDelayMs ?? 0));
      const toolTimeoutMs = opts?.toolTimeoutMs != null && opts.toolTimeoutMs > 0 ? opts.toolTimeoutMs : 0;

      const invokeWithTimeout = async (fn: ToolHandler, cArgs: unknown[]): Promise<unknown> => {
        if (toolTimeoutMs <= 0) return await fn(...cArgs);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            Promise.resolve().then(() => fn(...cArgs)),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`Tool call timed out after ${toolTimeoutMs}ms`)), toolTimeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      const signals: AbortSignal[] = [];
      if (opts?.signal) signals.push(opts.signal);
      if (opts?.timeoutMs != null && opts.timeoutMs > 0) signals.push(AbortSignal.timeout(opts.timeoutMs));
      const activeSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      const makeAborted = (): AgentRunResult => ({
        status: "aborted",
        kind: "Aborted",
        message: String(activeSignal?.reason ?? "Agent execution aborted"),
        turns,
        toolCalls,
        totalFuel,
        snapshots,
        toolTrace,
      });

      if (activeSignal?.aborted) return makeAborted();

      let env = eng.snapshotJs(code, "[]", fuel, maxMem);
      totalFuel += env.fuelUsed ?? 0;

      while (env.status === "suspended") {
        if (activeSignal?.aborted) return makeAborted();
        if (turns >= maxTurns) {
          return {
            status: "faulted",
            kind: "MaxTurnsExceeded",
            message: `Agent exceeded maxTurns (${maxTurns})`,
            turns,
            toolCalls,
            totalFuel,
            snapshots,
            toolTrace,
          };
        }
        const turnT0 = performance.now();
        turns += 1;
        const snapHex = typeof env.snapshot === "string" ? env.snapshot : undefined;
        if (snapHex) snapshots.push(snapHex);

        const calls: Array<{ id: number; name: string; args: unknown[] }> = Array.isArray(env.calls) ? env.calls : [];
        toolCalls += calls.length;

        // SPEC Section 5.3.2: execute all batched calls concurrently (with retry, per-tool timeout & AbortSignal race)!
        const batchPromise = Promise.all(
          calls.map(async (c) => {
            const cArgs = Array.isArray(c.args) ? c.args : [];
            const callT0 = performance.now();
            opts?.onToolCall?.({ id: c.id, name: c.name, args: cArgs, turn: turns });
            const fn = handlers[c.name];
            if (!fn) {
              const error = `Unauthorized tool '${c.name}'`;
              toolTrace.push({
                turn: turns,
                id: c.id,
                name: c.name,
                args: cArgs,
                ok: false,
                durationMs: Number((performance.now() - callT0).toFixed(3)),
                attempts: 0,
                error,
              });
              return { id: c.id, ok: false, error };
            }
            let lastErr = "";
            for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
              try {
                const value = await invokeWithTimeout(fn, cArgs);
                toolTrace.push({
                  turn: turns,
                  id: c.id,
                  name: c.name,
                  args: cArgs,
                  ok: true,
                  durationMs: Number((performance.now() - callT0).toFixed(3)),
                  attempts: attempt,
                });
                return { id: c.id, ok: true, value };
              } catch (err: any) {
                lastErr = String(err?.message ?? err);
                if (attempt <= maxRetries && retryDelayMs > 0 && !activeSignal?.aborted) {
                  await new Promise((r) => setTimeout(r, retryDelayMs));
                }
              }
            }
            toolTrace.push({
              turn: turns,
              id: c.id,
              name: c.name,
              args: cArgs,
              ok: false,
              durationMs: Number((performance.now() - callT0).toFixed(3)),
              attempts: maxRetries + 1,
              error: lastErr,
            });
            return { id: c.id, ok: false, error: lastErr };
          }),
        );

        let results: Array<{ id: number; ok: boolean; value?: unknown; error?: string }>;
        if (activeSignal) {
          let onAbort: (() => void) | undefined;
          const abortPromise = new Promise<"__aborted__">((resolveAbort) => {
            if (activeSignal.aborted) {
              resolveAbort("__aborted__");
              return;
            }
            onAbort = () => resolveAbort("__aborted__");
            activeSignal.addEventListener("abort", onAbort, { once: true });
          });
          const raced = await Promise.race([batchPromise, abortPromise]);
          if (onAbort) activeSignal.removeEventListener("abort", onAbort);
          if (raced === "__aborted__" || activeSignal.aborted) return makeAborted();
          results = raced;
        } else {
          results = await batchPromise;
        }

        env = eng.resumeJs(String(env.snapshot), JSON.stringify(results), fuel, maxMem);
        totalFuel += env.fuelUsed ?? 0;
        opts?.onTurn?.({
          turn: turns,
          toolCalls: calls.length,
          snapshot: snapHex,
          elapsedMs: Number((performance.now() - turnT0).toFixed(3)),
        });
      }

      return {
        status: env.status,
        value: env.value,
        kind: env.kind,
        message: env.message,
        hint: env.hint,
        turns,
        toolCalls,
        totalFuel,
        snapshots,
        toolTrace,
      };
    },

    compileExoj(code: string, opts?: ExojCompileOptions): ExojCompileResult {
      const arch = opts?.arch ?? "native";
      const base = arch === "native" ? "exoj" : `exoj-${arch}`;
      const target = opts?.strictMath ? `${base}-strict` : base;
      const res = eng.aotCompileJs(code, target);
      if (res && res.ok === true && typeof res.exojHex === "string") {
        return { ...res, bytes: Buffer.from(res.exojHex, "hex") };
      }
      return { ok: false, error: res?.error ?? res?.message ?? "EXOJ compilation failed" };
    },

    async evalNativeJit(code: string, opts?: NativeJitEvalOptions): Promise<ExocompEnvelope> {
      const nativeBin = process.env.EXOCOMP_NATIVE_BIN || resolve(SDK_ROOT, "native", "jit", "exocomp-native");
      if (!existsSync(nativeBin)) {
        return sandbox.evalHybrid(code, opts);
      }
      if (!nativeDaemon) {
        nativeDaemon = new NativeJitDaemon(nativeBin);
      }
      const env = await nativeDaemon.eval(code, {
        mode: opts?.mode ?? "auto",
        strictMath: opts?.strictMath ?? false,
        iters: Math.max(1, Math.floor(opts?.iters ?? 1)),
        warmup: Math.max(0, Math.floor(opts?.warmup ?? 0)),
        fuel: Math.max(1, Math.floor(opts?.fuel ?? Math.max(defaultFuel, 10_000_000))),
        maxMem: Math.max(4096, Math.floor(opts?.maxMem ?? Math.max(defaultMaxMem, 8 * 1024 * 1024))),
        maxDepth: Math.max(1, Math.floor(opts?.maxDepth ?? 512)),
      });
      totalEvals += 1;
      if ((env as any).backend === "pure-verin-jit") tier1Evals += 1;
      else tier0Evals += 1;
      cumulativeFuel += env.fuelUsed ?? 0;
      return env;
    },

    async runAgentNative(code: string, handlers: Record<string, ToolHandler>, opts?: AgentRunOptions): Promise<AgentRunResult> {
      const nativeBin = process.env.EXOCOMP_NATIVE_BIN || resolve(SDK_ROOT, "native", "jit", "exocomp-native");
      if (!existsSync(nativeBin)) {
        return sandbox.runAgent(code, handlers, opts);
      }
      if (!nativeDaemon) {
        nativeDaemon = new NativeJitDaemon(nativeBin);
      }
      const fuel = Math.max(1, Math.floor(opts?.fuel ?? Math.max(defaultFuel, 10_000_000)));
      const maxMem = Math.max(4096, Math.floor(opts?.maxMem ?? Math.max(defaultMaxMem, 8 * 1024 * 1024)));
      const maxRounds = opts?.maxRounds ?? 32;
      const results: unknown[] = [];
      let totalRunUs = 0;
      let rounds = 0;
      let toolCalls = 0;
      for (; rounds < maxRounds; rounds++) {
        const env = await nativeDaemon.evalWithTools(code, JSON.stringify(results), { fuel, maxMem });
        totalRunUs += Number((env as any).runUs ?? 0);
        if (env.status !== "suspended") {
          return {
            ...env,
            rounds: rounds + 1,
            toolCalls,
            runUs: totalRunUs,
          } as AgentRunResult;
        }
        const pending = (env.calls ?? []) as Array<{ id: number; name: string; args: unknown[] }>;
        if (pending.length === 0) {
          return { ...env, rounds: rounds + 1, toolCalls, runUs: totalRunUs } as AgentRunResult;
        }
        const batch = await Promise.all(
          pending.map(async (call) => {
            const fn = handlers[call.name];
            if (!fn) return { ok: false, error: `Unknown tool: ${call.name}` };
            try {
              const v = await fn(...(call.args ?? []));
              return { ok: true, value: v };
            } catch (err: any) {
              return { ok: false, error: String(err?.message ?? err) };
            }
          })
        );
        for (let i = 0; i < pending.length; i++) {
          const b = batch[i];
          results.push(b.ok ? { id: pending[i].id, ok: true, value: b.value } : { id: pending[i].id, ok: false, error: b.error });
          toolCalls += 1;
        }
      }
      return { status: "faulted", kind: "MaxRoundsExceeded", message: `Exceeded ${maxRounds} tool rounds`, rounds, toolCalls } as AgentRunResult;
    },

    createSession(sessionOpts?: ExocompSessionOptions): ExocompSession {
      return buildSessionOverEngine(eng, false, {
        ...sessionOpts,
        limits: {
          fuel: sessionOpts?.limits?.fuel ?? defaultFuel,
          maxMem: sessionOpts?.limits?.maxMem ?? defaultMaxMem,
          ...sessionOpts?.limits,
        },
      });
    },

    restoreSession(bytes: Uint8Array, sessionOpts?: ExocompSessionOptions): ExocompSession {
      return buildSessionOverEngine(eng, false, {
        ...sessionOpts,
        limits: {
          fuel: sessionOpts?.limits?.fuel ?? defaultFuel,
          maxMem: sessionOpts?.limits?.maxMem ?? defaultMaxMem,
          ...sessionOpts?.limits,
        },
      }, bytes);
    },

    close(): void {
      if (!closed) {
        closed = true;
        nativeDaemon?.close();
        nativeDaemon = null;
        eng.close();
      }
    },
  };
  return sandbox;
}

export interface ExocompPoolOptions extends SandboxOptions {
  /** Number of concurrent zero-capability isolate workers in the pool (default: 4, clamped 1..32). */
  size?: number;
}

export interface ExocompPoolStats extends SandboxStats {
  size: number;
  busy: number;
  idle: number;
  queued: number;
  totalTasks: number;
  peakConcurrency: number;
  closed: boolean;
}

export interface ExocompPool {
  readonly size: number;
  readonly mode: "fast" | "safe";
  /** Run an arbitrary callback with an exclusively leased sandbox worker from the pool. */
  withWorker<T>(fn: (sandbox: ExocompSandbox) => T | Promise<T>): Promise<T>;
  eval(code: string, opts?: EvalOptions): Promise<ExocompEnvelope>;
  evalHybrid(code: string, opts?: EvalOptions): Promise<HybridEvalResult>;
  evalNativeJit(code: string, opts?: NativeJitEvalOptions): Promise<ExocompEnvelope>;
  runAgent(
    code: string,
    handlers: Record<string, ToolHandler>,
    opts?: AgentRunOptions,
  ): Promise<AgentRunResult>;
  check(code: string): Promise<ExocompEnvelope>;
  explain(code: string): Promise<any>;
  profile(code: string, opts?: EvalOptions & { iters?: number }): Promise<ProfileResult>;
  /** Evaluate a batch of scripts with bounded concurrency (`pool.size`), preserving input order. */
  evalAll(
    scripts: string[],
    opts?: EvalOptions & { hybrid?: boolean },
  ): Promise<Array<ExocompEnvelope | HybridEvalResult>>;
  /** Run a batch of Code Mode agent tasks with bounded concurrency (`pool.size`), preserving input order. */
  runAgentAll(
    tasks: Array<{ code: string; handlers: Record<string, ToolHandler>; opts?: AgentRunOptions }>,
  ): Promise<AgentRunResult[]>;
  stats(): ExocompPoolStats;
  close(): void;
}

export async function createExocompPool(opts?: ExocompPoolOptions): Promise<ExocompPool> {
  const size = Math.max(1, Math.min(32, Math.floor(opts?.size ?? 4)));
  const workers = await Promise.all(
    Array.from({ length: size }, () =>
      createExocompSandbox({
        engine: opts?.engine,
        defaultFuel: opts?.defaultFuel,
        defaultMaxMem: opts?.defaultMaxMem,
      }),
    ),
  );
  const idleQueue: ExocompSandbox[] = [...workers];
  const waiters: Array<{ resolve: (sb: ExocompSandbox) => void; reject: (err: Error) => void }> = [];
  let busy = 0;
  let totalTasks = 0;
  let peakConcurrency = 0;
  let closed = false;

  const acquire = (): Promise<ExocompSandbox> => {
    if (closed) return Promise.reject(new Error("ExocompPool is closed"));
    const next = idleQueue.shift();
    if (next) return Promise.resolve(next);
    return new Promise<ExocompSandbox>((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  const release = (sb: ExocompSandbox): void => {
    if (closed) return;
    const w = waiters.shift();
    if (w) {
      w.resolve(sb);
    } else {
      idleQueue.push(sb);
    }
  };

  const pool: ExocompPool = {
    size,
    mode: workers[0]!.mode,

    async withWorker<T>(fn: (sandbox: ExocompSandbox) => T | Promise<T>): Promise<T> {
      const sb = await acquire();
      busy += 1;
      totalTasks += 1;
      if (busy > peakConcurrency) peakConcurrency = busy;
      try {
        return await fn(sb);
      } finally {
        busy -= 1;
        release(sb);
      }
    },

    eval(code: string, evalOpts?: EvalOptions): Promise<ExocompEnvelope> {
      return pool.withWorker((sb) => sb.eval(code, evalOpts));
    },

    evalHybrid(code: string, evalOpts?: EvalOptions): Promise<HybridEvalResult> {
      return pool.withWorker((sb) => sb.evalHybrid(code, evalOpts));
    },

    evalNativeJit(code: string, evalOpts?: NativeJitEvalOptions): Promise<ExocompEnvelope> {
      return pool.withWorker((sb) => sb.evalNativeJit(code, evalOpts));
    },

    runAgent(
      code: string,
      handlers: Record<string, ToolHandler>,
      runOpts?: AgentRunOptions,
    ): Promise<AgentRunResult> {
      return pool.withWorker((sb) => sb.runAgent(code, handlers, runOpts));
    },

    check(code: string): Promise<ExocompEnvelope> {
      return pool.withWorker((sb) => sb.check(code));
    },

    explain(code: string): Promise<any> {
      return pool.withWorker((sb) => sb.explain(code));
    },

    profile(code: string, profileOpts?: EvalOptions & { iters?: number }): Promise<ProfileResult> {
      return pool.withWorker((sb) => sb.profile(code, profileOpts));
    },

    async evalAll(
      scripts: string[],
      evalOpts?: EvalOptions & { hybrid?: boolean },
    ): Promise<Array<ExocompEnvelope | HybridEvalResult>> {
      return Promise.all(
        scripts.map((s) => (evalOpts?.hybrid ? pool.evalHybrid(s, evalOpts) : pool.eval(s, evalOpts))),
      );
    },

    async runAgentAll(
      tasks: Array<{ code: string; handlers: Record<string, ToolHandler>; opts?: AgentRunOptions }>,
    ): Promise<AgentRunResult[]> {
      return Promise.all(tasks.map((t) => pool.runAgent(t.code, t.handlers, t.opts)));
    },

    stats(): ExocompPoolStats {
      let totalEvals = 0;
      let tier0Evals = 0;
      let tier1Evals = 0;
      let aotCacheHits = 0;
      let aotCacheSize = 0;
      let totalFuel = 0;
      for (const w of workers) {
        const s = w.stats();
        totalEvals += s.totalEvals;
        tier0Evals += s.tier0Evals;
        tier1Evals += s.tier1Evals;
        aotCacheHits += s.aotCacheHits;
        aotCacheSize += s.aotCacheSize;
        totalFuel += s.totalFuel;
      }
      return {
        size,
        busy,
        idle: idleQueue.length,
        queued: waiters.length,
        totalTasks,
        peakConcurrency,
        closed,
        totalEvals,
        tier0Evals,
        tier1Evals,
        aotCacheHits,
        aotCacheSize,
        totalFuel,
      };
    },

    close(): void {
      if (closed) return;
      closed = true;
      while (waiters.length > 0) {
        waiters.shift()!.reject(new Error("ExocompPool closed while task was queued"));
      }
      idleQueue.length = 0;
      for (const w of workers) w.close();
    },
  };

  return pool;
}

// ============================================================================
// Phase 3: Stateful Code Mode REPL Sessions + Durable Host ABI + O(1) Fork
// ============================================================================

export interface ExocompSessionLimits {
  fuel?: number;
  maxMem?: number;
  maxOutputBytes?: number;
  maxValueDepth?: number;
  sliceMs?: number;
  /** Cooperative fuel-slice size (`> 0` enables mid-loop yielding & `suspend()` preemption). */
  sliceFuel?: number;
  /** Maximum permitted `EXOC v2` snapshot size in bytes (enforced by `save()`). */
  maxSnapshotBytes?: number;
  maxTurnsPerEval?: number;
}

export interface ExocompSessionOptions {
  engine?: "fast" | "safe";
  tools?: HostToolMap;
  limits?: ExocompSessionLimits;
  metadata?: unknown;
  /** Keep checkpoint bytes per turn for instant `rollback()` / time-travel (default: true). */
  keepHistory?: boolean;
  /** Force save -> verify -> restore round-trip on every turn (also enabled via EXOCOMP_ROUNDTRIP=1). */
  roundtripVerify?: boolean;
}

export interface SessionEvalOptions {
  fuel?: number;
  maxMem?: number;
  /** Override cooperative fuel-slice size for this turn (`> 0`). */
  sliceFuel?: number;
  /** Override wall-clock slice budget in ms for this turn (`> 0`). */
  sliceMs?: number;
  /** If true, return `{ status: "yielded" }` immediately after one fuel slice so caller can checkpoint/fork/resume. */
  yieldAfterSlice?: boolean;
  /** If true, return `{ status: "suspended", calls }` immediately on host tool suspension without auto-running handlers. */
  suspendOnTool?: boolean;
  signal?: AbortSignal;
  /** If true and a `Host.durableFn` starts a job, suspend immediately after `start()` and return pending durable token bundle. */
  suspendOnDurable?: boolean;
}

export interface SessionResumeOptions extends SessionEvalOptions {
  /** Optional explicit host tool call results to deliver directly on resume (zero replay). */
  toolResults?: Array<{ id: number; ok: boolean; value?: unknown; error?: string }>;
}

export interface SessionVerifyInfo {
  status: string;
  ok?: boolean;
  version?: number;
  byteLen?: number;
  turnCount?: number;
  totalFuel?: number;
  objCount?: number;
  strCount?: number;
  fnCount?: number;
  romHash?: string;
  vmActive?: number;
  vmFp?: number;
  vmSp?: number;
  remainingFuel?: number;
  vars?: string[];
  metadata?: unknown;
  kind?: string;
  message?: string;
}

export interface SessionEvalResult extends ExocompEnvelope {
  turns: number;
  toolCalls: number;
  suggestions?: readonly string[];
  truncated?: boolean;
  /** Present when suspended mid-durable-job (can be saved and resumed in another process). */
  durableTokens?: Record<string, { name: string; token: unknown }>;
}

export interface ExocompSession {
  readonly id: string;
  readonly label: string;
  eval(code: string, opts?: SessionEvalOptions): Promise<SessionEvalResult>;
  call(fnName: string, args?: unknown[], opts?: SessionEvalOptions): Promise<SessionEvalResult>;
  /** Cooperatively request the currently running turn to yield cleanly at the next slice or `await` boundary. */
  suspend(): void;
  /** Resume a cooperatively yielded (`status === "yielded"`), tool-suspended (`status === "suspended"`), or durable-suspended session with zero replay. */
  resume(opts?: SessionResumeOptions): Promise<SessionEvalResult>;
  /** Resume a suspended session with pending durable jobs (calls `wait(token)` without re-running `start()`, zero replay). */
  resumeDurable(opts?: SessionEvalOptions): Promise<SessionEvalResult>;
  /** Return signed `EXOC v2` binary snapshot (or durable bundle if a durable job is suspended). Enforces `maxSnapshotBytes`. */
  save(): { bytes: Uint8Array; meta: SessionVerifyInfo };
  /** Instant O(1) branch sharing the current EXOC v2 snapshot bytes (works both idle and mid-flight!). */
  fork(label?: string): ExocompSession;
  /** List saved checkpoint turns (0 = initial empty session). */
  history(): Array<{ turn: number; bytesLen: number }>;
  /** Time-travel back to a previous turn checkpoint (default: previous turn). */
  rollback(turnIndex?: number): boolean;
  /** Return currently persisted top-level variable & function names. */
  vars(): string[];
  /** Verify current EXOC v2 snapshot integrity without executing guest code. */
  verify(): SessionVerifyInfo;
  close(): void;
}

// Durable envelope header ("EXOD" = EXOC v2 + pending durable host job metadata)
const EXOD_MAGIC = new Uint8Array([69, 88, 79, 68]); // "EXOD"

interface PendingDurableState {
  code?: string;
  callKind?: "eval" | "call";
  fnName?: string;
  argsJson?: string;
  resolvedResults: Array<{ id: number; ok: boolean; value?: unknown; error?: string }>;
  pendingCalls: Array<{ id: number; name: string; key: string; token: unknown }>;
}

function packDurableBundle(exocV2: Uint8Array, pending: PendingDurableState): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(pending));
  const out = new Uint8Array(4 + 4 + metaBytes.length + exocV2.length);
  out.set(EXOD_MAGIC, 0);
  new DataView(out.buffer).setUint32(4, metaBytes.length, true);
  out.set(metaBytes, 8);
  out.set(exocV2, 8 + metaBytes.length);
  return out;
}

function unpackDurableBundle(raw: Uint8Array): { exocV2: Uint8Array; pending: PendingDurableState | null } {
  if (
    raw.length >= 8 &&
    raw[0] === 69 && raw[1] === 88 && raw[2] === 79 && raw[3] === 68
  ) {
    const metaLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(4, true);
    if (8 + metaLen <= raw.length) {
      const metaText = new TextDecoder("utf-8").decode(raw.subarray(8, 8 + metaLen));
      const pending = JSON.parse(metaText) as PendingDurableState;
      const exocV2 = new Uint8Array(raw.subarray(8 + metaLen));
      return { exocV2, pending };
    }
  }
  return { exocV2: new Uint8Array(raw), pending: null };
}

let sessionSeq = 0;

function buildSessionOverEngine(
  eng: Awaited<ReturnType<typeof loadExocompEngine>>,
  ownsEngine: boolean,
  options: ExocompSessionOptions = {},
  initialBytes?: Uint8Array,
  label = "main",
): ExocompSession {
  const id = `sess_${++sessionSeq}_${Date.now().toString(36)}`;
  const tools: HostToolMap = options.tools ?? {};
  const defaultFuel = options.limits?.fuel ?? 1_000_000;
  const defaultMaxMem = options.limits?.maxMem ?? 8 * 1024 * 1024;
  const defaultSliceFuel = options.limits?.sliceFuel ?? 0;
  const defaultSliceMs = options.limits?.sliceMs ?? 0;
  const maxSnapshotBytes = options.limits?.maxSnapshotBytes ?? 0;
  const maxOutputBytes = options.limits?.maxOutputBytes ?? 0;
  const maxValueDepth = options.limits?.maxValueDepth ?? 64;
  const maxTurnsPerEval = options.limits?.maxTurnsPerEval ?? 32;
  const keepHistory = options.keepHistory ?? true;
  const roundtripVerify = options.roundtripVerify ?? process.env.EXOCOMP_ROUNDTRIP === "1";

  let stateBytes: Uint8Array;
  let pendingDurable: PendingDurableState | null = null;
  if (initialBytes) {
    const unpacked = unpackDurableBundle(initialBytes);
    const vr = eng.sessionVerifyJs(unpacked.exocV2);
    if (!vr || vr.status !== "completed" || vr.ok !== true) {
      throw new Error(`Invalid EXOC v2 session snapshot: ${vr?.message ?? "verification failed"}`);
    }
    stateBytes = unpacked.exocV2;
    pendingDurable = unpacked.pending;
  } else {
    stateBytes = eng.sessionCreateJs(defaultMaxMem, JSON.stringify(options.metadata ?? null));
  }

  const checkpoints: Uint8Array[] = [stateBytes];
  let closed = false;
  let callCounter = 0;
  let suspendRequested = false;

  const enforceOutputCap = (env: SessionEvalResult): SessionEvalResult => {
    if (maxOutputBytes <= 0 || env.value === undefined) return env;
    const serialized = JSON.stringify(env.value) ?? "";
    const byteLen = Buffer.byteLength(serialized, "utf8");
    if (byteLen <= maxOutputBytes) return env;
    env.value = serialized.slice(0, maxOutputBytes);
    env.truncated = true;
    return env;
  };

  const runHooksBefore = async (hooks: readonly { before?: (c: HostCallContext) => void | Promise<void> }[], ctx: HostCallContext) => {
    for (const h of hooks) {
      if (h.before) await h.before(ctx);
    }
  };
  const runHooksAfter = async (
    hooks: readonly { after?: (c: HostCallContext, o: ObserveOutcome) => void | Promise<void> }[],
    ctx: HostCallContext,
    outcome: ObserveOutcome,
  ) => {
    for (let i = hooks.length - 1; i >= 0; i--) {
      const h = hooks[i]!;
      if (h.after) await h.after(ctx, outcome);
    }
  };

  const driveExecution = async (
    kind: "eval" | "call" | "resume",
    payload: { code?: string; fnName?: string; argsJson?: string },
    opts: SessionResumeOptions = {},
    resumePending?: PendingDurableState,
  ): Promise<SessionEvalResult> => {
    if (closed) throw new Error("ExocompSession is closed");
    const fuel = opts.fuel ?? (kind === "resume" ? 0 : defaultFuel);
    const maxMem = opts.maxMem ?? defaultMaxMem;
    const effSliceMs = opts.sliceMs ?? defaultSliceMs;
    const effSliceFuel = opts.sliceFuel ?? (defaultSliceFuel > 0 ? defaultSliceFuel : (effSliceMs > 0 ? 5000 : 0));
    const ac = new AbortController();
    const onAbort = () => ac.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    let sliceTimer: ReturnType<typeof setTimeout> | undefined;
    let sliceTimeExpired = false;
    if (effSliceMs > 0) {
      sliceTimer = setTimeout(() => {
        sliceTimeExpired = true;
        ac.abort(new Error(`SliceExceeded (${effSliceMs}ms)`));
      }, effSliceMs);
    }

    suspendRequested = false;
    let currentState = stateBytes;
    let pendingDeliver: Array<{ id: number; ok: boolean; value?: unknown; error?: string }> =
      opts.toolResults ? [...opts.toolResults] : [];
    let toolCalls = 0;
    let turns = 0;
    let stepMode: "eval" | "call" | "resume" = kind;
    let resumeFuel = fuel;

    try {
      // If resuming durable tokens, wait() on them first without ever re-calling start() or replaying pre-await code!
      if (resumePending) {
        if (resumePending.resolvedResults.length > 0) {
          pendingDeliver.push(...resumePending.resolvedResults);
        }
        if (resumePending.pendingCalls.length > 0) {
          const waited = await Promise.all(
            resumePending.pendingCalls.map(async (pc) => {
              const resolved = resolveHostTool(tools, pc.name);
              if (!resolved.ok || resolved.tool.spec.__exoHostKind !== "durableFn") {
                return { id: pc.id, ok: false, error: `Durable tool '${pc.name}' not found on resume` };
              }
              const spec = resolved.tool.spec as HostDurableFnSpec<any>;
              const ctx: HostCallContext = {
                key: pc.key,
                path: resolved.tool.path,
                args: [],
                signal: ac.signal,
                suspending: () => suspendRequested,
              };
              const t0 = performance.now();
              try {
                const val = await spec.wait(pc.token, ctx);
                checkValueDepth(val, maxValueDepth);
                if (!suspendRequested) {
                  await runHooksAfter(resolved.tool.hooks, ctx, { status: "success", value: val, durationMs: performance.now() - t0 });
                }
                return { id: pc.id, ok: true, value: val };
              } catch (err: any) {
                const dur = performance.now() - t0;
                if (ac.signal.aborted) {
                  if (spec.cancel) await spec.cancel(pc.token);
                  if (!suspendRequested) {
                    await runHooksAfter(resolved.tool.hooks, ctx, { status: "interrupted", durationMs: dur });
                  }
                  return { id: pc.id, ok: false, error: "Aborted" };
                }
                await runHooksAfter(resolved.tool.hooks, ctx, { status: "failure", error: err, durationMs: dur });
                return { id: pc.id, ok: false, error: err instanceof Error ? err.message : String(err) };
              }
            }),
          );
          pendingDeliver.push(...waited);
        }
        pendingDurable = null;
        stepMode = "resume";
      }

      while (true) {
        if (ac.signal.aborted && !sliceTimeExpired && !suspendRequested) {
          return { status: "aborted", kind: "AbortError", message: String(ac.signal.reason ?? "Aborted"), turns, toolCalls };
        }
        turns += 1;
        const toolJson = pendingDeliver.length > 0 ? JSON.stringify(pendingDeliver) : "";
        const step =
          stepMode === "eval"
            ? eng.sessionEvalSliceJs(currentState, payload.code!, toolJson, resumeFuel, effSliceFuel, maxMem)
            : stepMode === "call"
              ? eng.sessionCallSliceJs(currentState, payload.fnName!, payload.argsJson ?? "[]", toolJson, resumeFuel, effSliceFuel, maxMem)
              : eng.sessionResumeJs(currentState, toolJson, resumeFuel, effSliceFuel, maxMem);

        // After the initial step, ALL subsequent steps resume directly from `currentState` with ZERO replay!
        pendingDeliver = [];
        stepMode = "resume";
        resumeFuel = 0;

        if (step.envelope.status === "yielded") {
          if (!step.stateBytes) {
            return { status: "faulted", kind: "SnapshotError", message: "Missing yielded state bytes", turns, toolCalls };
          }
          if (roundtripVerify) {
            const vr = eng.sessionVerifyJs(step.stateBytes);
            if (!vr.ok) throw new Error(`EXOCOMP_ROUNDTRIP verify failed on yield: ${vr.message}`);
          }
          currentState = step.stateBytes;
          if (opts.yieldAfterSlice || suspendRequested || sliceTimeExpired) {
            stateBytes = currentState;
            const reason = suspendRequested ? "suspend" : "slice";
            suspendRequested = false;
            return {
              ...step.envelope,
              status: "yielded",
              reason,
              turns,
              toolCalls,
            };
          }
          if (effSliceMs > 0) {
            // Yield once to Node event loop so AbortSignal / suspend() timers can fire cleanly
            await new Promise<void>((r) => setImmediate(r));
          }
          continue;
        }

        if (step.envelope.status !== "suspended") {
          if (step.envelope.status === "completed" && step.stateBytes) {
            if (roundtripVerify) {
              const vr = eng.sessionVerifyJs(step.stateBytes);
              if (!vr.ok) throw new Error(`EXOCOMP_ROUNDTRIP verify failed: ${vr.message}`);
            }
            stateBytes = step.stateBytes;
            pendingDurable = null;
            if (keepHistory) checkpoints.push(stateBytes);
          }
          return enforceOutputCap({ ...step.envelope, turns, toolCalls });
        }

        // Suspended on pending host tool call(s) — save exact zero-replay checkpoint!
        if (!step.stateBytes) {
          return { status: "faulted", kind: "SnapshotError", message: "Missing suspended state bytes", turns, toolCalls };
        }
        if (roundtripVerify) {
          const vr = eng.sessionVerifyJs(step.stateBytes);
          if (!vr.ok) throw new Error(`EXOCOMP_ROUNDTRIP verify failed on suspend: ${vr.message}`);
        }
        currentState = step.stateBytes;

        if (opts.suspendOnTool || suspendRequested) {
          stateBytes = currentState;
          suspendRequested = false;
          return {
            ...step.envelope,
            status: "suspended",
            turns,
            toolCalls,
          };
        }

        if (turns >= maxTurnsPerEval) {
          return {
            status: "faulted",
            kind: "MaxTurnsExceeded",
            message: `Session exceeded maxTurnsPerEval (${maxTurnsPerEval})`,
            turns,
            toolCalls,
          };
        }

        const calls: Array<{ id: number; name: string; args: unknown[] }> = Array.isArray((step.envelope as any).calls)
          ? (step.envelope as any).calls
          : [];
        toolCalls += calls.length;

        const startedDurables: Array<{ id: number; name: string; key: string; token: unknown }> = [];
        const batchResults = await Promise.all(
          calls.map(async (c) => {
            const cArgs = Array.isArray(c.args) ? c.args : [];
            const callKey = `${id}:${c.name}:${++callCounter}`;
            const resolved = resolveHostTool(tools, c.name);
            if (!resolved.ok) {
              const sug = resolved.suggestions.length > 0 ? ` Did you mean: ${resolved.suggestions.join(", ")}?` : "";
              return {
                id: c.id,
                ok: false,
                error: `${resolved.message}.${sug}`,
                suggestions: resolved.suggestions,
              };
            }
            try {
              checkValueDepth(cArgs, maxValueDepth);
            } catch (e: any) {
              return { id: c.id, ok: false, error: e.message };
            }
            const ctx: HostCallContext = {
              key: callKey,
              path: resolved.tool.path,
              args: cArgs,
              signal: ac.signal,
              suspending: () => Boolean(opts.suspendOnDurable) || suspendRequested,
            };
            const t0 = performance.now();
            try {
              await runHooksBefore(resolved.tool.hooks, ctx);
              if (resolved.tool.spec.__exoHostKind === "durableFn") {
                const dSpec = resolved.tool.spec as HostDurableFnSpec<any>;
                const token = await dSpec.start(cArgs, ctx);
                if (opts.suspendOnDurable || suspendRequested) {
                  startedDurables.push({ id: c.id, name: c.name, key: callKey, token });
                  return null; // suspend cleanly without firing `after` hook!
                }
                const val = await dSpec.wait(token, ctx);
                checkValueDepth(val, maxValueDepth);
                await runHooksAfter(resolved.tool.hooks, ctx, { status: "success", value: val, durationMs: performance.now() - t0 });
                return { id: c.id, ok: true, value: val };
              }
              const fSpec = resolved.tool.spec as HostFnSpec;
              const rawVal = fSpec.fn(cArgs, ctx);
              const val = fSpec.type === "sync" && !(rawVal instanceof Promise) ? rawVal : await rawVal;
              checkValueDepth(val, maxValueDepth);
              if (!suspendRequested) {
                await runHooksAfter(resolved.tool.hooks, ctx, { status: "success", value: val, durationMs: performance.now() - t0 });
              }
              return { id: c.id, ok: true, value: val };
            } catch (err: any) {
              const dur = performance.now() - t0;
              if (!suspendRequested) {
                const outcome: ObserveOutcome = ac.signal.aborted
                  ? { status: "interrupted", durationMs: dur }
                  : { status: "failure", error: err, durationMs: dur };
                await runHooksAfter(resolved.tool.hooks, ctx, outcome);
              }
              if (err instanceof HostFailure) {
                const sug = err.suggestions.length > 0 ? ` (suggestions: ${err.suggestions.join(", ")})` : "";
                return { id: c.id, ok: false, error: `[${err.kind}] ${err.message}${sug}` };
              }
              return { id: c.id, ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          }),
        );

        if (startedDurables.length > 0) {
          const coResolved: Array<{ id: number; ok: boolean; value?: unknown; error?: string }> = [];
          for (const r of batchResults) {
            if (r !== null) coResolved.push({ id: r.id, ok: r.ok, value: (r as any).value, error: (r as any).error });
          }
          // Persist the exact mid-await EXOC v2 checkpoint (zero replay on resume!)
          stateBytes = currentState;
          pendingDurable = {
            resolvedResults: coResolved,
            pendingCalls: startedDurables,
          };
          const durableTokens: Record<string, { name: string; token: unknown }> = {};
          for (const d of startedDurables) durableTokens[d.key] = { name: d.name, token: d.token };
          suspendRequested = false;
          return {
            status: "suspended",
            turns,
            toolCalls,
            durableTokens,
          };
        }

        for (const r of batchResults) {
          if (r !== null) pendingDeliver.push({ id: r.id, ok: r.ok, value: (r as any).value, error: (r as any).error });
        }
      }
    } finally {
      if (sliceTimer) clearTimeout(sliceTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    }
  };

  const session: ExocompSession = {
    id,
    label,

    eval(code: string, opts?: SessionEvalOptions): Promise<SessionEvalResult> {
      return driveExecution("eval", { code }, opts);
    },

    call(fnName: string, args: unknown[] = [], opts?: SessionEvalOptions): Promise<SessionEvalResult> {
      return driveExecution("call", { fnName, argsJson: JSON.stringify(args) }, opts);
    },

    suspend(): void {
      suspendRequested = true;
    },

    resume(opts?: SessionResumeOptions): Promise<SessionEvalResult> {
      if (pendingDurable) {
        const snap = pendingDurable;
        return driveExecution("resume", {}, opts, snap);
      }
      return driveExecution("resume", {}, opts);
    },

    resumeDurable(opts?: SessionEvalOptions): Promise<SessionEvalResult> {
      if (!pendingDurable) {
        return Promise.resolve({
          status: "rejected",
          kind: "SessionError",
          message: "No suspended durable calls to resume",
          turns: 0,
          toolCalls: 0,
        });
      }
      const snap = pendingDurable;
      return driveExecution("resume", {}, opts, snap);
    },

    save(): { bytes: Uint8Array; meta: SessionVerifyInfo } {
      const meta = eng.sessionVerifyJs(stateBytes) as SessionVerifyInfo;
      const bytes = pendingDurable ? packDurableBundle(stateBytes, pendingDurable) : new Uint8Array(stateBytes);
      if (maxSnapshotBytes > 0 && bytes.length > maxSnapshotBytes) {
        const err = new Error(
          `Snapshot size (${bytes.length} bytes) exceeds maxSnapshotBytes limit (${maxSnapshotBytes} bytes)`,
        );
        err.name = "SnapshotSizeError";
        throw err;
      }
      return { bytes, meta };
    },

    fork(forkLabel?: string): ExocompSession {
      const saved = session.save().bytes;
      return buildSessionOverEngine(eng, false, options, saved, forkLabel ?? `${label}-fork`);
    },

    history(): Array<{ turn: number; bytesLen: number }> {
      return checkpoints.map((b, idx) => ({ turn: idx, bytesLen: b.length }));
    },

    rollback(turnIndex?: number): boolean {
      if (checkpoints.length <= 1) return false;
      const target = turnIndex === undefined ? checkpoints.length - 2 : turnIndex;
      if (target < 0 || target >= checkpoints.length) return false;
      stateBytes = checkpoints[target]!;
      checkpoints.length = target + 1;
      pendingDurable = null;
      return true;
    },

    vars(): string[] {
      const vr = eng.sessionVerifyJs(stateBytes) as SessionVerifyInfo;
      return Array.isArray(vr?.vars) ? vr.vars : [];
    },

    verify(): SessionVerifyInfo {
      return eng.sessionVerifyJs(stateBytes) as SessionVerifyInfo;
    },

    close(): void {
      if (!closed) {
        closed = true;
        if (ownsEngine) eng.close();
      }
    },
  };

  return session;
}

/** Create a standalone zero-capability stateful Code Mode REPL session (`EXOC v2` backed). */
export async function createExocompSession(options: ExocompSessionOptions = {}): Promise<ExocompSession> {
  const eng = await loadExocompEngine(options.engine ?? "fast");
  return buildSessionOverEngine(eng, true, options);
}

/** Restore a standalone stateful Code Mode REPL session from signed `EXOC v2` (or `EXOD` durable) bytes. */
export async function restoreExocompSession(
  bytes: Uint8Array,
  options: ExocompSessionOptions = {},
): Promise<ExocompSession> {
  const eng = await loadExocompEngine(options.engine ?? "fast");
  return buildSessionOverEngine(eng, true, options, bytes);
}

// ============================================================================
// Live Resident Native Session Client (`exocomp-native --stdio` `SESS_*`)
// ============================================================================

export interface NativeExocompSession {
  readonly id: string;
  readonly label: string;
  readonly sid: number;
  eval(code: string, opts?: SessionEvalOptions): Promise<SessionEvalResult>;
  call(fnName: string, args?: unknown[], opts?: SessionEvalOptions): Promise<SessionEvalResult>;
  suspend(): void;
  resume(opts?: SessionResumeOptions): Promise<SessionEvalResult>;
  resumeDurable(opts?: SessionEvalOptions): Promise<SessionEvalResult>;
  save(): Promise<{ bytes: Uint8Array; meta: SessionVerifyInfo }>;
  fork(label?: string): Promise<NativeExocompSession>;
  vars(): Promise<string[]>;
  verify(): Promise<SessionVerifyInfo>;
  close(): Promise<void>;
}

export interface NativeSessionOptions extends ExocompSessionOptions {
  /** Override path to `exocomp-native` binary (defaults to `native/jit/exocomp-native`). */
  nativeBin?: string;
}

class NativeSessionDaemon {
  private readonly proc: ChildProcess;
  private buf: Buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private exited = false;
  private tail: Promise<unknown> = Promise.resolve();
  private refs = 0;

  constructor(binPath: string) {
    this.proc = spawn(binPath, ["--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc.stdout!.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (const w of this.waiters.splice(0, this.waiters.length)) w();
    });
    this.proc.on("exit", () => {
      this.exited = true;
      for (const w of this.waiters.splice(0, this.waiters.length)) w();
    });
  }

  retain(): void {
    this.refs += 1;
  }

  release(): void {
    this.refs -= 1;
    if (this.refs <= 0) {
      try {
        this.proc.stdin!.write("QUIT\n");
        this.proc.stdin!.end();
      } catch {}
      this.proc.kill();
    }
  }

  private async waitData(): Promise<void> {
    if (this.exited) throw new Error("NativeSessionDaemon exited unexpectedly");
    await new Promise<void>((r) => this.waiters.push(r));
  }

  private async readLine(): Promise<string> {
    while (true) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const line = this.buf.subarray(0, nl).toString("utf8");
        this.buf = this.buf.subarray(nl + 1);
        return line;
      }
      await this.waitData();
    }
  }

  private async readExact(n: number): Promise<Uint8Array> {
    while (this.buf.length < n) await this.waitData();
    const out = new Uint8Array(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }

  jsonCmd(header: string, ...payloads: Array<string | Uint8Array>): Promise<any> {
    return this.enqueue(async () => {
      this.proc.stdin!.write(header + "\n");
      for (const p of payloads) {
        if (p.length > 0) this.proc.stdin!.write(p);
      }
      return JSON.parse(await this.readLine());
    });
  }

  saveBytes(sid: number): Promise<Uint8Array> {
    return this.enqueue(async () => {
      this.proc.stdin!.write(`SESS_SAVE ${sid}\n`);
      const hdr = await this.readLine();
      if (!hdr.startsWith("BYTES ")) throw new Error(`SESS_SAVE failed: ${hdr}`);
      return this.readExact(Number.parseInt(hdr.slice(6), 10));
    });
  }
}

function resolveDefaultNativeBin(override?: string): string {
  if (override && existsSync(override)) return override;
  const candidate = resolve(SDK_ROOT, "native/jit/exocomp-native");
  if (existsSync(candidate)) return candidate;
  throw new Error(`exocomp-native binary not found at ${candidate}; run 'npm run build:pure-native'`);
}

function buildNativeSession(
  daemon: NativeSessionDaemon,
  sid: number,
  options: NativeSessionOptions,
  label = "main",
  initialPendingDurable: PendingDurableState | null = null,
): NativeExocompSession {
  daemon.retain();
  const id = `nsess_${++sessionSeq}_${Date.now().toString(36)}`;
  const tools: HostToolMap = options.tools ?? {};
  const defaultFuel = options.limits?.fuel ?? 1_000_000;
  const defaultMaxMem = options.limits?.maxMem ?? 8 * 1024 * 1024;
  const defaultSliceFuel = options.limits?.sliceFuel ?? 0;
  const defaultSliceMs = options.limits?.sliceMs ?? 0;
  const maxSnapshotBytes = options.limits?.maxSnapshotBytes ?? 0;
  const maxOutputBytes = options.limits?.maxOutputBytes ?? 0;
  const maxValueDepth = options.limits?.maxValueDepth ?? 64;
  const maxTurnsPerEval = options.limits?.maxTurnsPerEval ?? 32;

  let pendingDurable: PendingDurableState | null = initialPendingDurable;
  let closed = false;
  let callCounter = 0;
  let suspendRequested = false;

  const enforceOutputCap = (env: SessionEvalResult): SessionEvalResult => {
    if (maxOutputBytes <= 0 || env.value === undefined) return env;
    const serialized = JSON.stringify(env.value) ?? "";
    const byteLen = Buffer.byteLength(serialized, "utf8");
    if (byteLen <= maxOutputBytes) return env;
    env.value = serialized.slice(0, maxOutputBytes);
    env.truncated = true;
    return env;
  };

  const runHooksBefore = async (hooks: readonly { before?: (c: HostCallContext) => void | Promise<void> }[], ctx: HostCallContext) => {
    for (const h of hooks) {
      if (h.before) await h.before(ctx);
    }
  };
  const runHooksAfter = async (
    hooks: readonly { after?: (c: HostCallContext, o: ObserveOutcome) => void | Promise<void> }[],
    ctx: HostCallContext,
    outcome: ObserveOutcome,
  ) => {
    for (let i = hooks.length - 1; i >= 0; i--) {
      const h = hooks[i]!;
      if (h.after) await h.after(ctx, outcome);
    }
  };

  const driveNative = async (
    kind: "eval" | "call" | "resume",
    payload: { code?: string; fnName?: string; argsJson?: string },
    opts: SessionResumeOptions = {},
    resumePending?: PendingDurableState,
  ): Promise<SessionEvalResult> => {
    if (closed) throw new Error("NativeExocompSession is closed");
    const fuel = opts.fuel ?? (kind === "resume" ? 0 : defaultFuel);
    const maxMem = opts.maxMem ?? defaultMaxMem;
    const effSliceMs = opts.sliceMs ?? defaultSliceMs;
    const effSliceFuel = opts.sliceFuel ?? (defaultSliceFuel > 0 ? defaultSliceFuel : (effSliceMs > 0 ? 5000 : 0));
    const ac = new AbortController();
    const onAbort = () => ac.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    let sliceTimer: ReturnType<typeof setTimeout> | undefined;
    let sliceTimeExpired = false;
    if (effSliceMs > 0) {
      sliceTimer = setTimeout(() => {
        sliceTimeExpired = true;
        ac.abort(new Error(`SliceExceeded (${effSliceMs}ms)`));
      }, effSliceMs);
    }

    suspendRequested = false;
    let pendingDeliver: Array<{ id: number; ok: boolean; value?: unknown; error?: string }> =
      opts.toolResults ? [...opts.toolResults] : [];
    let toolCalls = 0;
    let turns = 0;
    let stepMode: "eval" | "call" | "resume" = kind;
    let resumeFuel = fuel;

    try {
      if (resumePending) {
        if (resumePending.resolvedResults.length > 0) pendingDeliver.push(...resumePending.resolvedResults);
        if (resumePending.pendingCalls.length > 0) {
          const waited = await Promise.all(
            resumePending.pendingCalls.map(async (pc) => {
              const resolved = resolveHostTool(tools, pc.name);
              if (!resolved.ok || resolved.tool.spec.__exoHostKind !== "durableFn") {
                return { id: pc.id, ok: false, error: `Durable tool '${pc.name}' not found on resume` };
              }
              const spec = resolved.tool.spec as HostDurableFnSpec<any>;
              const ctx: HostCallContext = { key: pc.key, path: resolved.tool.path, args: [], signal: ac.signal, suspending: () => suspendRequested };
              const t0 = performance.now();
              try {
                const val = await spec.wait(pc.token, ctx);
                checkValueDepth(val, maxValueDepth);
                if (!suspendRequested) await runHooksAfter(resolved.tool.hooks, ctx, { status: "success", value: val, durationMs: performance.now() - t0 });
                return { id: pc.id, ok: true, value: val };
              } catch (err: any) {
                const dur = performance.now() - t0;
                if (ac.signal.aborted && spec.cancel) await spec.cancel(pc.token);
                if (!suspendRequested) {
                  await runHooksAfter(resolved.tool.hooks, ctx, ac.signal.aborted ? { status: "interrupted", durationMs: dur } : { status: "failure", error: err, durationMs: dur });
                }
                return { id: pc.id, ok: false, error: err instanceof Error ? err.message : String(err) };
              }
            }),
          );
          pendingDeliver.push(...waited);
        }
        pendingDurable = null;
        stepMode = "resume";
      }

      while (true) {
        if (ac.signal.aborted && !sliceTimeExpired && !suspendRequested) {
          return { status: "aborted", kind: "AbortError", message: String(ac.signal.reason ?? "Aborted"), turns, toolCalls };
        }
        turns += 1;
        const tBuf = Buffer.from(pendingDeliver.length > 0 ? JSON.stringify(pendingDeliver) : "", "utf8");
        let env: ExocompEnvelope;
        if (stepMode === "eval") {
          const cBuf = Buffer.from(payload.code ?? "", "utf8");
          env = await daemon.jsonCmd(`SESS_EVAL_SLICE ${sid} ${resumeFuel} ${effSliceFuel} ${maxMem} ${cBuf.length} ${tBuf.length}`, cBuf, tBuf);
        } else if (stepMode === "call") {
          const fBuf = Buffer.from(payload.fnName ?? "", "utf8");
          const aBuf = Buffer.from(payload.argsJson ?? "[]", "utf8");
          env = await daemon.jsonCmd(`SESS_CALL_SLICE ${sid} ${resumeFuel} ${effSliceFuel} ${maxMem} ${fBuf.length} ${aBuf.length} ${tBuf.length}`, fBuf, aBuf, tBuf);
        } else {
          env = await daemon.jsonCmd(`SESS_RESUME ${sid} ${resumeFuel} ${effSliceFuel} ${maxMem} ${tBuf.length}`, tBuf);
        }

        pendingDeliver = [];
        stepMode = "resume";
        resumeFuel = 0;

        if (env.status === "yielded") {
          if (opts.yieldAfterSlice || suspendRequested || sliceTimeExpired) {
            const reason = suspendRequested ? "suspend" : "slice";
            suspendRequested = false;
            return { ...env, status: "yielded", reason, turns, toolCalls };
          }
          if (effSliceMs > 0) await new Promise<void>((r) => setImmediate(r));
          continue;
        }

        if (env.status !== "suspended") {
          if (env.status === "completed") pendingDurable = null;
          return enforceOutputCap({ ...env, turns, toolCalls });
        }

        if (opts.suspendOnTool || suspendRequested) {
          suspendRequested = false;
          return { ...env, status: "suspended", turns, toolCalls };
        }

        if (turns >= maxTurnsPerEval) {
          return { status: "faulted", kind: "MaxTurnsExceeded", message: `Session exceeded maxTurnsPerEval (${maxTurnsPerEval})`, turns, toolCalls };
        }

        const calls = Array.isArray(env.calls) ? env.calls : [];
        toolCalls += calls.length;
        const startedDurables: Array<{ id: number; name: string; key: string; token: unknown }> = [];
        const batchResults = await Promise.all(
          calls.map(async (c) => {
            const cArgs = Array.isArray(c.args) ? c.args : [];
            const callKey = `${id}:${c.name}:${++callCounter}`;
            const resolved = resolveHostTool(tools, c.name);
            if (!resolved.ok) {
              const sug = resolved.suggestions.length > 0 ? ` Did you mean: ${resolved.suggestions.join(", ")}?` : "";
              return { id: c.id, ok: false, error: `${resolved.message}.${sug}` };
            }
            const ctx: HostCallContext = { key: callKey, path: resolved.tool.path, args: cArgs, signal: ac.signal, suspending: () => Boolean(opts.suspendOnDurable) || suspendRequested };
            const t0 = performance.now();
            try {
              await runHooksBefore(resolved.tool.hooks, ctx);
              if (resolved.tool.spec.__exoHostKind === "durableFn") {
                const dSpec = resolved.tool.spec as HostDurableFnSpec<any>;
                const token = await dSpec.start(cArgs, ctx);
                if (opts.suspendOnDurable || suspendRequested) {
                  startedDurables.push({ id: c.id, name: c.name, key: callKey, token });
                  return null;
                }
                const val = await dSpec.wait(token, ctx);
                checkValueDepth(val, maxValueDepth);
                await runHooksAfter(resolved.tool.hooks, ctx, { status: "success", value: val, durationMs: performance.now() - t0 });
                return { id: c.id, ok: true, value: val };
              }
              const fSpec = resolved.tool.spec as HostFnSpec;
              const rawVal = fSpec.fn(cArgs, ctx);
              const val = fSpec.type === "sync" && !(rawVal instanceof Promise) ? rawVal : await rawVal;
              checkValueDepth(val, maxValueDepth);
              if (!suspendRequested) await runHooksAfter(resolved.tool.hooks, ctx, { status: "success", value: val, durationMs: performance.now() - t0 });
              return { id: c.id, ok: true, value: val };
            } catch (err: any) {
              const dur = performance.now() - t0;
              if (!suspendRequested) {
                await runHooksAfter(resolved.tool.hooks, ctx, ac.signal.aborted ? { status: "interrupted", durationMs: dur } : { status: "failure", error: err, durationMs: dur });
              }
              return { id: c.id, ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          }),
        );

        if (startedDurables.length > 0) {
          const coResolved = batchResults.filter((r): r is { id: number; ok: boolean; value?: unknown; error?: string } => r !== null);
          pendingDurable = { resolvedResults: coResolved, pendingCalls: startedDurables };
          const durableTokens: Record<string, { name: string; token: unknown }> = {};
          for (const d of startedDurables) durableTokens[d.key] = { name: d.name, token: d.token };
          suspendRequested = false;
          return { status: "suspended", turns, toolCalls, durableTokens };
        }
        for (const r of batchResults) if (r !== null) pendingDeliver.push(r);
      }
    } finally {
      if (sliceTimer) clearTimeout(sliceTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    }
  };

  return {
    id,
    label,
    sid,
    eval(code: string, opts?: SessionEvalOptions) {
      return driveNative("eval", { code }, opts);
    },
    call(fnName: string, args: unknown[] = [], opts?: SessionEvalOptions) {
      return driveNative("call", { fnName, argsJson: JSON.stringify(args) }, opts);
    },
    suspend() {
      suspendRequested = true;
    },
    resume(opts?: SessionResumeOptions) {
      return pendingDurable ? driveNative("resume", {}, opts, pendingDurable) : driveNative("resume", {}, opts);
    },
    resumeDurable(opts?: SessionEvalOptions) {
      if (!pendingDurable) {
        return Promise.resolve({ status: "rejected", kind: "SessionError", message: "No suspended durable calls to resume", turns: 0, toolCalls: 0 });
      }
      return driveNative("resume", {}, opts, pendingDurable);
    },
    async save() {
      if (closed) throw new Error("NativeExocompSession is closed");
      const raw = await daemon.saveBytes(sid);
      const meta = (await daemon.jsonCmd(`SESS_VERIFY ${raw.length}`, raw)) as SessionVerifyInfo;
      const bytes = pendingDurable ? packDurableBundle(raw, pendingDurable) : raw;
      if (maxSnapshotBytes > 0 && bytes.length > maxSnapshotBytes) {
        const err = new Error(`Snapshot size (${bytes.length} bytes) exceeds maxSnapshotBytes limit (${maxSnapshotBytes} bytes)`);
        err.name = "SnapshotSizeError";
        throw err;
      }
      return { bytes, meta };
    },
    async fork(forkLabel?: string) {
      if (closed) throw new Error("NativeExocompSession is closed");
      const res = await daemon.jsonCmd(`SESS_FORK ${sid}`);
      if (res.status !== "completed" || typeof res.sid !== "number") {
        throw new Error(`Native session fork failed: ${res.message ?? JSON.stringify(res)}`);
      }
      return buildNativeSession(daemon, res.sid, options, forkLabel ?? `${label}-fork`, pendingDurable ? { ...pendingDurable } : null);
    },
    async vars() {
      const vr = await this.verify();
      return Array.isArray(vr.vars) ? vr.vars : [];
    },
    async verify() {
      const raw = await daemon.saveBytes(sid);
      return (await daemon.jsonCmd(`SESS_VERIFY ${raw.length}`, raw)) as SessionVerifyInfo;
    },
    async close() {
      if (!closed) {
        closed = true;
        try {
          await daemon.jsonCmd(`SESS_CLOSE ${sid}`);
        } catch {}
        daemon.release();
      }
    },
  };
}

/** Create a live resident native Code Mode session (`exocomp-native --stdio`, ~0.10 ms `call()`, full `EXOC v2` portability). */
export async function createNativeExocompSession(options: NativeSessionOptions = {}): Promise<NativeExocompSession> {
  const binPath = resolveDefaultNativeBin(options.nativeBin);
  const daemon = new NativeSessionDaemon(binPath);
  const maxMem = options.limits?.maxMem ?? 8 * 1024 * 1024;
  const metaBuf = Buffer.from(JSON.stringify(options.metadata ?? null), "utf8");
  const res = await daemon.jsonCmd(`SESS_CREATE ${maxMem} ${metaBuf.length}`, metaBuf);
  if (res.status !== "completed" || typeof res.sid !== "number") {
    daemon.release();
    throw new Error(`Failed to create native session: ${res.message ?? JSON.stringify(res)}`);
  }
  return buildNativeSession(daemon, res.sid, options, "main");
}

/** Restore a live resident native session from signed `EXOC v2` (or `EXOD` durable) bytes (portable across WASM & Native). */
export async function restoreNativeExocompSession(
  bytes: Uint8Array,
  options: NativeSessionOptions = {},
): Promise<NativeExocompSession> {
  const binPath = resolveDefaultNativeBin(options.nativeBin);
  const daemon = new NativeSessionDaemon(binPath);
  const unpacked = unpackDurableBundle(bytes);
  const maxMem = options.limits?.maxMem ?? 8 * 1024 * 1024;
  const res = await daemon.jsonCmd(`SESS_RESTORE ${maxMem} ${unpacked.exocV2.length}`, unpacked.exocV2);
  if (res.status !== "completed" || typeof res.sid !== "number") {
    daemon.release();
    throw new Error(`Invalid EXOC v2 session snapshot: ${res.message ?? "verification failed"}`);
  }
  return buildNativeSession(daemon, res.sid, options, "main", unpacked.pending);
}
