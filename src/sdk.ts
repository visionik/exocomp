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
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { explainCode, loadExocompEngine, renderToolsDts, type ExocompEnvelope } from "../bin/exocomp.ts";

const SDK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Persistent warm `exocomp-native --stdio` daemon using lossless `EVALX` framing (<0.5 ms round-trip). */
class NativeJitDaemon {
  private readonly binPath: string;
  private proc: ChildProcess | null = null;
  private queue: Array<{ resolve: (v: ExocompEnvelope) => void; reject: (e: Error) => void }> = [];
  private closed = false;

  constructor(binPath: string) {
    this.binPath = binPath;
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
    const child = this.ensureStarted();
    const payload = Buffer.from(code, "utf8");
    const hdr = `EVALX ${opts.mode} ${opts.strictMath ? 1 : 0} ${opts.iters} ${opts.warmup} ${opts.fuel} ${opts.maxMem} ${opts.maxDepth} ${payload.length}\n`;
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      child.stdin!.write(hdr);
      if (payload.length > 0) child.stdin!.write(payload);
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
  /** Compile strict TS/JS into a signed `EXOJ` native machine-code binary via the Pure-Verin JIT. */
  compileExoj(code: string, opts?: ExojCompileOptions): ExojCompileResult;
  /** Evaluate via standalone Pure-Verin native binary (`native/jit/exocomp-native`), falling back to `evalHybrid`. */
  evalNativeJit(code: string, opts?: NativeJitEvalOptions): Promise<ExocompEnvelope>;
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
