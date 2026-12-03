import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";
import { createInterface } from "node:readline";
import { stripTypeScriptTypes } from "node:module";

// Load Verin compiler from local checkout (with fallback to installed verin-lang)
const VERIN_LOCAL = process.env.VERIN_PATH ?? "/home/visionik/projects/statescript/dist/index.js";
const verin: any = await import(VERIN_LOCAL);

export const {
  compile,
  initMachine,
  createLiveMachine,
  createWasmRtMachine,
  buildNativeBinary,
  detectLlvmToolchain,
  emitLlvm,
  emitCHeader,
  CompileError,
} = verin;

export const llvmToolchain = detectLlvmToolchain();

export interface ThreeEngineResult<T = unknown> {
  safe: T;
  fast: T;
  native: T;
  safeWasm: Uint8Array;
  fastWasm: Uint8Array;
}

export interface RunVerinOptions {
  baseDir?: string;
  virtualModules?: Record<string, string>;
  asan?: boolean;
  profile?: "dev" | "fast" | "release";
}

/**
 * Compile and run a standalone Verin snippet across all 3 engines:
 *   1. Safe WASM (--mode safe)
 *   2. Fast i64 WASM (--mode fast --runtime wasm-rt)
 *   3. LLVM Native (--target native --mode fast, default-deny allowCapabilities: [])
 */
export function runVerin3Engines<T = unknown>(
  src: string,
  opts: RunVerinOptions = {},
): ThreeEngineResult<T> {
  const compileOpts: Record<string, unknown> = {};
  if (opts.baseDir) compileOpts.baseDir = opts.baseDir;
  if (opts.virtualModules) compileOpts.virtualModules = opts.virtualModules;

  // 1. Safe WASM
  const { wasm: safeWasm } = compile(src, { ...compileOpts, mode: "safe" });
  const safeRes = initMachine(safeWasm);
  const safe = safeRes.output as T;

  // 2. Fast i64 WASM
  const { wasm: fastWasm, checked } = compile(src, {
    ...compileOpts,
    mode: "fast",
    runtime: "wasm-rt",
  });
  const fm = createWasmRtMachine(fastWasm);
  let fast: T;
  try {
    fast = fm.snapshot.output as T;
  } finally {
    fm.destroy?.();
  }

  // 3. LLVM Native (default-deny: zero ambient OS capabilities)
  let native: T = fast;
  if (llvmToolchain.available) {
    const dir = mkdtempSync(join(tmpdir(), "exocomp-native-"));
    try {
      const exe = join(dir, "run");
      const driver = `#include "machine.h"
#include <stdio.h>
int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  VerinVal j = verin_json_encode(h, h->output);
  VerinStr* s = (VerinStr*)(uintptr_t)(j & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  verin_machine_free(m);
  return 0;
}`;
      buildNativeBinary(checked, {
        mode: "fast",
        kind: "exe",
        outPath: exe,
        profile: opts.profile ?? "dev",
        allowCapabilities: [],
        driverCSource: driver,
        ...(opts.asan
          ? { extraCFlags: ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"], noCache: true }
          : {}),
      });
      const stdout = execFileSync(exe, {
        encoding: "utf8",
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
      });
      native = JSON.parse(stdout) as T;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return { safe, fast, native, safeWasm, fastWasm };
}

export function assertVerin3EnginesEqual<T = unknown>(
  src: string,
  expected: T,
  opts: RunVerinOptions = {},
): ThreeEngineResult<T> {
  const res = runVerin3Engines<T>(src, opts);
  assert.deepEqual(res.safe, expected, "Safe WASM mismatch");
  assert.deepEqual(res.fast, expected, "Fast i64 WASM mismatch");
  if (llvmToolchain.available) {
    assert.deepEqual(res.native, expected, "LLVM Native mismatch");
  }
  return res;
}

/** Normalize JS values into deterministic JSON-comparable form matching Exocomp's envelope. */
export function normalizeJsValue(v: unknown): unknown {
  if (v === undefined) return { __exo: "undefined" };
  if (v === null) return null;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { __exo: "NaN" };
    if (v === Infinity) return { __exo: "Infinity" };
    if (v === -Infinity) return { __exo: "-Infinity" };
    if (Object.is(v, -0)) return 0;
    return v;
  }
  if (typeof v === "boolean" || typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(normalizeJsValue);
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>)) {
      out[k] = normalizeJsValue((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  if (typeof v === "function") return { __exo: "function" };
  return String(v);
}

/** Run JS/TS source in Node.js (V8) strict mode as the reference oracle. */
export function runNodeOracle(
  jsOrTsSource: string,
): { status: "completed"; value: unknown } | { status: "faulted"; kind: string; message: string } {
  const wrappedTs = `"use strict";\n(function() {\n${jsOrTsSource}\n})()`;
  let wrapped = wrappedTs;
  try {
    wrapped = stripTypeScriptTypes(wrappedTs, { mode: "transform" });
  } catch {
    // Fallback: let V8 report syntax error if TS stripping failed
  }
  try {
    const sandbox = Object.create(null);
    sandbox.TextEncoder = TextEncoder;
    sandbox.TextDecoder = TextDecoder;
    sandbox.URL = URL;
    sandbox.URLSearchParams = URLSearchParams;
    const val = vm.runInNewContext(wrapped, sandbox, { timeout: 2000 });
    // Round-trip through JSON to normalize cross-realm V8 Array/Object prototypes
    const normalized = JSON.parse(JSON.stringify(normalizeJsValue(val)));
    return { status: "completed", value: normalized };
  } catch (err: any) {
    const name = err?.name ?? "Error";
    return {
      status: "faulted",
      kind: "UncaughtException",
      message: `${name}: ${err?.message ?? String(err)}`,
    };
  }
}

export interface ExocompEnvelope {
  status: "completed" | "suspended" | "faulted" | "rejected";
  value?: unknown;
  kind?: string;
  message?: string;
  fuelUsed?: number;
  memBytes?: number;
}

function hashVerinTree(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith(".verin")) {
        h.update(full);
        h.update(readFileSync(full));
      }
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 16);
}

/**
 * Persistent 4-way differential test runner for Exocomp.
 * Compiles `src/exocomp.verin` ONCE to Safe WASM, Fast i64 WASM, and LLVM Native
 * (with content-addressed disk caching in `.exocomp-cache/` unless `noCache` or `asan` is set),
 * then executes any number of JS/TS guest programs across all 4 engines.
 */
export class ExocompDiffRunner {
  private safeMachine: any;
  private fastMachine: any;
  private nativeDir: string | null = null;
  private nativeProc: ChildProcessWithoutNullStreams | null = null;
  private nativeLineIter: AsyncIterator<string> | null = null;
  public safeWasm: Uint8Array;
  public fastWasm: Uint8Array;
  public checked: any;
  public llvmIr: string;

  constructor(
    entryPath: string,
    opts: { asan?: boolean; profile?: "dev" | "fast" | "release"; noCache?: boolean } = {},
  ) {
    const absEntry = resolve(entryPath);
    const baseDir = dirname(absEntry);
    const src = readFileSync(absEntry, "utf8");
    const profile = opts.profile ?? "dev";
    const useCache = !opts.asan && !opts.noCache;
    const cacheDir = resolve(baseDir, "..", ".exocomp-cache");
    const srcHash = useCache ? hashVerinTree(baseDir) : "";
    const safeCachePath = useCache ? join(cacheDir, `runner-safe-${srcHash}.wasm`) : "";
    const llCachePath = useCache ? join(cacheDir, `runner-llvm-${srcHash}.ll`) : "";
    const exeCachePath = useCache ? join(cacheDir, `runner-native-${profile}-${srcHash}`) : "";

    // 1. Safe WASM
    if (useCache && existsSync(safeCachePath)) {
      this.safeWasm = new Uint8Array(readFileSync(safeCachePath));
    } else {
      const safeCompiled = compile(src, { baseDir, mode: "safe" });
      this.safeWasm = safeCompiled.wasm;
      if (useCache) {
        mkdirSync(cacheDir, { recursive: true });
        const tmp = `${safeCachePath}.${process.pid}.tmp`;
        writeFileSync(tmp, this.safeWasm);
        renameSync(tmp, safeCachePath);
      }
    }
    this.safeMachine = createLiveMachine(this.safeWasm, {}, { fuelLimit: 50_000_000 });

    // 2. Fast i64 WASM (always provides `checked` AST/manifest metadata)
    const fastCompiled = compile(src, { baseDir, mode: "fast", runtime: "wasm-rt" });
    this.fastWasm = fastCompiled.wasm;
    this.checked = fastCompiled.checked;
    this.fastMachine = createWasmRtMachine(this.fastWasm, {}, undefined, { fuelLimit: 50_000_000 });

    // 3. LLVM Native persistent worker process (zero ambient caps!)
    if (useCache && existsSync(llCachePath)) {
      this.llvmIr = readFileSync(llCachePath, "utf8");
    } else {
      this.llvmIr = emitLlvm(this.checked, { mode: "fast" });
      if (useCache) {
        mkdirSync(cacheDir, { recursive: true });
        const tmp = `${llCachePath}.${process.pid}.tmp`;
        writeFileSync(tmp, this.llvmIr, "utf8");
        renameSync(tmp, llCachePath);
      }
    }
    if (llvmToolchain.available) {
      let exePath: string;
      if (useCache && existsSync(exeCachePath)) {
        exePath = exeCachePath;
      } else {
        this.nativeDir = mkdtempSync(join(tmpdir(), "exocomp-runner-"));
        const exe = join(this.nativeDir, "exocomp_test_runner");
        const driver = `#include "machine.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

int main(void) {
  VerinMachine* m = verin_machine_new(50000000, 1);
  verin_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  size_t cap = 65536;
  char* line = (char*)malloc(cap);
  while (1) {
    int64_t fuel = 0;
    int64_t max_mem = 0;
    size_t hex_len = 0;
    if (scanf("%lld %lld %zu", (long long*)&fuel, (long long*)&max_mem, &hex_len) != 3) break;
    int sep = fgetc(stdin); // consume single space
    (void)sep;
    if (hex_len + 4 > cap) {
      cap = hex_len + 4096;
      line = (char*)realloc(line, cap);
    }
    if (hex_len > 0) {
      size_t got = fread(line, 1, hex_len, stdin);
      if (got != hex_len) break;
    }
    // consume trailing newline
    int ch = fgetc(stdin);
    (void)ch;
    size_t src_len = hex_len / 2;
    char* src_buf = (char*)malloc(src_len + 1);
    for (size_t i = 0; i < src_len; i++) {
      int hi = hex_val(line[i * 2]);
      int lo = hex_val(line[i * 2 + 1]);
      src_buf[i] = (char)((hi << 4) | lo);
    }
    src_buf[src_len] = '\\0';
    VerinVal sarg = verin_str_lit(h, src_buf, (uint32_t)src_len);
    VerinVal res = verin_view_evalJs(m, sarg, (double)fuel, (double)max_mem);
    VerinStr* rs = (VerinStr*)(uintptr_t)(res & VERIN_PTR_MASK);
    fwrite(rs->ptr, 1, rs->len, stdout);
    fputc('\\n', stdout);
    fflush(stdout);
    free(src_buf);
    verin_rt_reset_step(h);
  }
  free(line);
  verin_machine_free(m);
  return 0;
}
`;
        buildNativeBinary(this.checked, {
          mode: "fast",
          kind: "exe",
          outPath: exe,
          profile,
          allowCapabilities: [],
          driverCSource: driver,
          ...(opts.asan
            ? { extraCFlags: ["-fsanitize=address,undefined", "-fno-omit-frame-pointer"], noCache: true }
            : {}),
        });
        if (useCache) {
          mkdirSync(cacheDir, { recursive: true });
          const tmp = `${exeCachePath}.${process.pid}.tmp`;
          writeFileSync(tmp, readFileSync(exe), { mode: 0o755 });
          renameSync(tmp, exeCachePath);
          exePath = exeCachePath;
        } else {
          exePath = exe;
        }
      }
      this.nativeProc = spawn(exePath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0" },
      });
      const rl = createInterface({ input: this.nativeProc.stdout });
      this.nativeLineIter = rl[Symbol.asyncIterator]();
    }
  }

  evalSafe(jsSource: string, fuel = 100_000, maxMem = 4 * 1024 * 1024): ExocompEnvelope {
    return JSON.parse(String(this.safeMachine.view("evalJs", jsSource, fuel, maxMem))) as ExocompEnvelope;
  }

  evalFast(jsSource: string, fuel = 100_000, maxMem = 4 * 1024 * 1024): ExocompEnvelope {
    return JSON.parse(String(this.fastMachine.view("evalJs", jsSource, fuel, maxMem))) as ExocompEnvelope;
  }

  async evalNative(jsSource: string, fuel = 100_000, maxMem = 4 * 1024 * 1024): Promise<ExocompEnvelope> {
    if (!this.nativeProc || !this.nativeLineIter) {
      return this.evalFast(jsSource, fuel, maxMem);
    }
    const hex = Buffer.from(jsSource, "utf8").toString("hex");
    this.nativeProc.stdin.write(`${fuel} ${maxMem} ${hex.length} ${hex}\n`);
    const next = await this.nativeLineIter.next();
    if (next.done) {
      throw new Error(`Native runner exited unexpectedly while evaluating: ${jsSource}`);
    }
    return JSON.parse(next.value) as ExocompEnvelope;
  }

  async eval3Engines(
    jsSource: string,
    fuel = 100_000,
    maxMem = 4 * 1024 * 1024,
  ): Promise<{ safe: ExocompEnvelope; fast: ExocompEnvelope; native: ExocompEnvelope }> {
    const safe = this.evalSafe(jsSource, fuel, maxMem);
    const fast = this.evalFast(jsSource, fuel, maxMem);
    const native = await this.evalNative(jsSource, fuel, maxMem);
    return { safe, fast, native };
  }

  /**
   * 4-way differential assertion:
   *   Safe WASM == Fast i64 WASM == LLVM Native == Node.js (V8)
   */
  async assert4WayEqual(
    jsSource: string,
    opts: { fuel?: number; maxMem?: number; label?: string } = {},
  ): Promise<{ safe: ExocompEnvelope; fast: ExocompEnvelope; native: ExocompEnvelope; node: unknown }> {
    const label = opts.label ?? jsSource.slice(0, 60);
    const { safe, fast, native } = await this.eval3Engines(
      jsSource,
      opts.fuel ?? 100_000,
      opts.maxMem ?? 4 * 1024 * 1024,
    );
    const node = runNodeOracle(jsSource);

    // 3-engine Exocomp parity (exact status, value/kind, fuelUsed)
    assert.deepEqual(safe.status, fast.status, `[${label}] Safe vs Fast status mismatch`);
    assert.deepEqual(safe.value, fast.value, `[${label}] Safe vs Fast value mismatch`);
    assert.deepEqual(safe.kind, fast.kind, `[${label}] Safe vs Fast kind mismatch`);
    assert.deepEqual(safe.fuelUsed, fast.fuelUsed, `[${label}] Safe vs Fast fuel mismatch`);

    if (llvmToolchain.available) {
      assert.deepEqual(native.status, fast.status, `[${label}] Native vs Fast status mismatch`);
      assert.deepEqual(native.value, fast.value, `[${label}] Native vs Fast value mismatch`);
      assert.deepEqual(native.kind, fast.kind, `[${label}] Native vs Fast kind mismatch`);
      assert.deepEqual(native.fuelUsed, fast.fuelUsed, `[${label}] Native vs Fast fuel mismatch`);
    }

    // 4th engine: V8 (Node.js) oracle parity
    assert.equal(fast.status, node.status, `[${label}] Exocomp (${fast.status}: ${fast.message ?? ""}) vs Node (${node.status}: ${(node as any).message ?? ""})`);
    if (node.status === "completed") {
      assert.deepEqual(fast.value, node.value, `[${label}] Exocomp vs Node value mismatch`);
    }

    return { safe, fast, native, node };
  }

  close(): void {
    this.fastMachine?.destroy?.();
    if (this.nativeProc) {
      try {
        this.nativeProc.stdin.end();
        this.nativeProc.kill();
      } catch {
        // ignore
      }
      this.nativeProc = null;
    }
    if (this.nativeDir) {
      rmSync(this.nativeDir, { recursive: true, force: true });
      this.nativeDir = null;
    }
  }
}
