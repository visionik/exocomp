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
import { loadExocompEngine, type ExocompEnvelope } from "../bin/exocomp.ts";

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
}

export type ToolHandler = (...args: any[]) => unknown | Promise<unknown>;

export interface AgentRunResult {
  status: "completed" | "faulted" | "rejected" | "suspended";
  value?: unknown;
  kind?: string;
  message?: string;
  hint?: string;
  turns: number;
  toolCalls: number;
  totalFuel: number;
  snapshots: string[];
  deniedTools?: string[];
}

export interface WasmAotInstance {
  exports: Record<string, (...args: number[]) => number>;
  memory?: WebAssembly.Memory;
  wasmBytes: Uint8Array;
  exported: Array<{ name: string; params: number; locals: number; usesMemory?: boolean; simd?: boolean }>;
  skipped: Array<{ name: string; reason: string }>;
}

export interface HybridEvalResult extends ExocompEnvelope {
  tier: 0 | 1;
  aotBytes?: number;
  aotCacheHit?: boolean;
}

export interface ExocompSandbox {
  readonly mode: "fast" | "safe";
  readonly cacheHit: boolean;
  readonly wasmBytes: number;
  eval(code: string, opts?: EvalOptions): ExocompEnvelope;
  evalHybrid(code: string, opts?: EvalOptions): Promise<HybridEvalResult>;
  check(code: string): ExocompEnvelope;
  inspect(code: string): any;
  aot(code: string, target?: "wasm" | "llvm"): any;
  instantiateWasmAot(code: string): Promise<WasmAotInstance>;
  snapshot(code: string, results?: unknown[], opts?: EvalOptions): any;
  resume(snapshotHex: string, results?: unknown[], opts?: EvalOptions): any;
  runAgent(code: string, handlers: Record<string, ToolHandler>, opts?: AgentRunOptions): Promise<AgentRunResult>;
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

  return {
    mode: eng.mode,
    cacheHit: eng.cacheHit,
    wasmBytes: eng.wasmBytes,

    eval(code: string, opts?: EvalOptions): ExocompEnvelope {
      return eng.evalJs(code, opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
    },

    async evalHybrid(code: string, opts?: EvalOptions): Promise<HybridEvalResult> {
      const cached = hybridCache.get(code);
      if (cached) {
        if (cached.kind === "tier1") {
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
        if (cached.kind === "rejected") {
          return { ...cached.envelope, tier: 0, aotCacheHit: true };
        }
        const env = eng.evalJs(code, opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
        return { ...env, tier: 0, aotCacheHit: true };
      }

      const aot = eng.aotCompileJs(code, "wasm");
      if (aot.status === "rejected") {
        cacheHybridPut(code, { kind: "rejected", envelope: aot });
        return { ...aot, tier: 0, aotCacheHit: false };
      }
      if (aot.status === "completed" && aot.hasMain && typeof aot.wasmHex === "string") {
        const bytes = new Uint8Array(Buffer.from(aot.wasmHex, "hex"));
        const { instance } = await WebAssembly.instantiate(bytes);
        const mainFn = (instance.exports as Record<string, unknown>).__exo_main as (() => number) | undefined;
        if (typeof mainFn === "function") {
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
      cacheHybridPut(code, { kind: "tier0" });
      const env = eng.evalJs(code, opts?.fuel ?? defaultFuel, opts?.maxMem ?? defaultMaxMem);
      return { ...env, tier: 0, aotCacheHit: false };
    },

    check(code: string): ExocompEnvelope {
      return eng.checkJs(code);
    },

    inspect(code: string): any {
      return eng.inspectJs(code);
    },

    aot(code: string, target: "wasm" | "llvm" = "wasm"): any {
      return eng.aotCompileJs(code, target);
    },

    async instantiateWasmAot(code: string): Promise<WasmAotInstance> {
      const out = eng.aotCompileJs(code, "wasm");
      if (out.status !== "completed" || typeof out.wasmHex !== "string") {
        throw new Error(`Exocomp AOT failed [${out.kind ?? "Error"}]: ${out.message ?? "unknown error"}`);
      }
      const bytes = new Uint8Array(Buffer.from(out.wasmHex, "hex"));
      const { instance } = await WebAssembly.instantiate(bytes);
      const rawExp = instance.exports as Record<string, unknown>;
      const fns: Record<string, (...args: number[]) => number> = {};
      let memory: WebAssembly.Memory | undefined;
      for (const [k, v] of Object.entries(rawExp)) {
        if (v instanceof WebAssembly.Memory) memory = v;
        else if (typeof v === "function") fns[k] = v as (...args: number[]) => number;
      }
      return {
        exports: fns,
        memory,
        wasmBytes: bytes,
        exported: out.exported ?? [],
        skipped: out.skipped ?? [],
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
            deniedTools: denied,
          };
        }
      }

      let turns = 0;
      let toolCalls = 0;
      let totalFuel = 0;
      const snapshots: string[] = [];

      let env = eng.snapshotJs(code, "[]", fuel, maxMem);
      totalFuel += env.fuelUsed ?? 0;

      while (env.status === "suspended") {
        if (turns >= maxTurns) {
          return {
            status: "faulted",
            kind: "MaxTurnsExceeded",
            message: `Agent exceeded maxTurns (${maxTurns})`,
            turns,
            toolCalls,
            totalFuel,
            snapshots,
          };
        }
        turns += 1;
        if (typeof env.snapshot === "string") snapshots.push(env.snapshot);

        const calls: Array<{ id: number; name: string; args: unknown[] }> = Array.isArray(env.calls) ? env.calls : [];
        toolCalls += calls.length;

        // SPEC Section 5.3.2: execute all batched calls concurrently!
        const results = await Promise.all(
          calls.map(async (c) => {
            const fn = handlers[c.name];
            if (!fn) {
              return { id: c.id, ok: false, error: `Unauthorized tool '${c.name}'` };
            }
            try {
              const value = await fn(...(Array.isArray(c.args) ? c.args : []));
              return { id: c.id, ok: true, value };
            } catch (err: any) {
              return { id: c.id, ok: false, error: String(err?.message ?? err) };
            }
          }),
        );

        env = eng.resumeJs(String(env.snapshot), JSON.stringify(results), fuel, maxMem);
        totalFuel += env.fuelUsed ?? 0;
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
      };
    },

    close(): void {
      eng.close();
    },
  };
}
