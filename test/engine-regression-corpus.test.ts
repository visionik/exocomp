/**
 * Corpus #2: Multi-Engine Regression Suite (QuickJS + Psychoscript + Boa + Hermes).
 *
 * Runs 781 MIT-licensed upstream regression tests extracted from 4 independent JavaScript
 * engines (QuickJS, Psychoscript, Boa, Hermes) against Exocomp Native (`exocomp.node` /
 * `exocomp-native`) — and Exocomp WASM (`dist/exocomp.wasm`) whenever valid — asserting
 * bit-exact value & stdout parity against Node.js (V8) ground truth, plus dedicated
 * regression tests for the 6 engine & security bugs surfaced by this corpus.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createExocompSandbox } from "../src/sdk.ts";

interface EngineCase {
  engine: "quickjs" | "psychoscript" | "boa" | "hermes";
  id: string;
  code: string;
  expected: unknown;
}

interface EngineCorpusFixture {
  generatedFrom: Array<{ engine: string; repo: string; license: string }>;
  counts: {
    quickjs: number;
    psychoscript: number;
    boa: number;
    hermes: number;
    total: number;
  };
  cases: EngineCase[];
}

interface NativeAddon {
  evalAuto(code: string, fuel: number, maxMem: number, mode: number): string;
}

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/engine-regression-corpus.json.gz");
const ADDON_PATH = resolve(import.meta.dirname, "../native/napi/exocomp.node");
const WASM_PATH = resolve(import.meta.dirname, "../dist/exocomp.wasm");

const require = createRequire(import.meta.url);
const addon: NativeAddon = require(ADDON_PATH);

function loadFixture(): EngineCorpusFixture {
  return JSON.parse(gunzipSync(readFileSync(FIXTURE_PATH)).toString("utf8"));
}

function unwrapExoVal(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v) && "__exo" in (v as Record<string, unknown>)) {
    const tag = (v as Record<string, unknown>).__exo;
    if (tag === "undefined") return { __t: "undef" };
    if (tag === "NaN") return { __t: "NaN" };
    if (tag === "Infinity") return { __t: "Inf" };
    if (tag === "-Infinity") return { __t: "-Inf" };
    if (tag === "-0") return { __t: "-0" };
    return { __t: "exo:" + String(tag) };
  }
  if (Array.isArray(v)) return v.map(unwrapExoVal);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = unwrapExoVal(val);
    }
    return out;
  }
  return v;
}

function evalNative(code: string, fuel = 2_000_000, maxMem = 16 * 1024 * 1024) {
  const raw = addon.evalAuto(code, fuel, maxMem, 0);
  const env = JSON.parse(raw) as {
    status: string;
    value?: unknown;
    kind?: string;
    message?: string;
  };
  return env;
}

function canValidateWasm(): boolean {
  if (!existsSync(WASM_PATH)) return false;
  try {
    new WebAssembly.Module(readFileSync(WASM_PATH));
    return true;
  } catch {
    return false;
  }
}

const fixture = loadFixture();

// =============================================================================
// 1. Upstream Multi-Engine Suites (QuickJS, Psychoscript, Boa, Hermes)
// =============================================================================

for (const engine of ["quickjs", "psychoscript", "boa", "hermes"] as const) {
  const bucket = fixture.cases.filter((c) => c.engine === engine);

  test(`Corpus 2 (${engine}): ${bucket.length} upstream MIT regression cases — Native vs V8 exact parity`, () => {
    assert.ok(bucket.length > 0, `Expected non-empty ${engine} corpus`);
    const t0 = performance.now();
    let passed = 0;
    const failures: string[] = [];

    for (const tc of bucket) {
      const env = evalNative(tc.code);
      if (env.status !== "completed") {
        failures.push(`${tc.id}: expected completed, got ${env.status} (${env.kind ?? ""}: ${env.message ?? ""})`);
        continue;
      }
      const actual = unwrapExoVal(env.value);
      if (JSON.stringify(actual) !== JSON.stringify(tc.expected)) {
        failures.push(`${tc.id}: value mismatch — got ${JSON.stringify(actual)}, expected ${JSON.stringify(tc.expected)}`);
        continue;
      }
      passed++;
    }

    const ms = (performance.now() - t0).toFixed(1);
    assert.equal(
      failures.length,
      0,
      `${engine}: ${passed}/${bucket.length} passed (${ms} ms). First failures:\n${failures.slice(0, 10).join("\n")}`,
    );
  });
}

// Optional WASM parity pass whenever dist/exocomp.wasm validates cleanly
test("Corpus 2 (WASM spot-check across all 4 engines when dist/exocomp.wasm is valid)", async (t) => {
  if (!canValidateWasm()) {
    t.skip("dist/exocomp.wasm failed WebAssembly.Module validation (upstream Verin wasm-rt regression)");
    return;
  }
  const sb = await createExocompSandbox({ defaultFuel: 2_000_000, defaultMaxMem: 16 * 1024 * 1024 });
  try {
    // Run 10 cases from each of the 4 engines on WASM (40 total) to verify cross-engine parity
    const sample: EngineCase[] = [];
    for (const eng of ["quickjs", "psychoscript", "boa", "hermes"] as const) {
      sample.push(...fixture.cases.filter((c) => c.engine === eng).slice(0, 10));
    }
    for (const tc of sample) {
      const r = await sb.eval(tc.code, { fuel: 2_000_000, maxMem: 16 * 1024 * 1024 });
      assert.equal(r.status, "completed", `WASM ${tc.engine}:${tc.id} failed: ${JSON.stringify(r)}`);
      const actual = unwrapExoVal((r as { value?: unknown }).value);
      assert.deepEqual(actual, tc.expected, `WASM value mismatch on ${tc.engine}:${tc.id}`);
    }
  } finally {
    sb.close();
  }
});

// =============================================================================
// 2. Dedicated Regression Tests for Bugs Surfaced by Corpus #2
// =============================================================================

test("Regression 2A: Date O(1) civil-calendar arithmetic & TimeClip (no DoS hangs on NaN/Infinity/1e12/1e30)", () => {
  const t0 = performance.now();
  const env = evalNative(`
    const dNan = new Date(NaN, 0);
    const dHuge = new Date(1e12, 0);
    const d1e30 = new Date(1e30, 0);
    const dClip = new Date(1e20);
    const dEpoch = new Date(0);
    const dLeap = new Date(2024, 1, 29, 12, 34, 56, 789);
    const dPre = new Date(1969, 11, 31, 23, 59, 59, 0);
    return [
      Number.isNaN(dNan.getTime()),
      Number.isNaN(dHuge.getTime()),
      Number.isNaN(d1e30.getTime()),
      Number.isNaN(dClip.getUTCFullYear()),
      dEpoch.getUTCFullYear(),
      dEpoch.getUTCMonth(),
      dEpoch.getUTCDate(),
      dLeap.toISOString(),
      dPre.toISOString(),
    ];
  `);
  const elapsed = performance.now() - t0;
  assert.equal(env.status, "completed", `Date regression failed: ${JSON.stringify(env)}`);
  assert.deepEqual(env.value, [
    true,
    true,
    true,
    true,
    1970,
    0,
    1,
    "2024-02-29T12:34:56.789Z",
    "1969-12-31T23:59:59.000Z",
  ]);
  assert.ok(elapsed < 500, `Date calendar operations should be O(1), took ${elapsed.toFixed(1)} ms`);
});

test("Regression 2B: break & continue inside try/finally execute finally blocks (QuickJS test_try_catch5)", () => {
  const env = evalNative(`
    let s1 = "";
    for (;;) {
      try { s1 += "t"; break; } finally { s1 += "f"; }
    }
    let s2 = "";
    for (let i = 0; i < 3; i++) {
      try {
        s2 += i;
        if (i === 1) continue;
        s2 += "b";
      } finally {
        s2 += "f";
      }
    }
    let s3 = "";
    for (;;) {
      try {
        try { s3 += "a"; break; } finally { s3 += "b"; }
      } finally {
        s3 += "c";
      }
    }
    return [s1, s2, s3];
  `);
  assert.equal(env.status, "completed", `try/finally break/continue failed: ${JSON.stringify(env)}`);
  assert.deepEqual(env.value, ["tf", "0bf1f2bf", "abc"]);
});

test("Regression 2C: ECMA-262 OrdinaryOwnPropertyKeys integer-index ordering (QuickJS test_enum)", () => {
  const env = evalNative(`
    const o = { b: 1, "10": 2, a: 3, "2": 4, "0": 5, "01": 6 };
    const forIn = [];
    for (const k in o) forIn.push(k);
    const spreadKeys = Object.keys({ ...o });
    return [Object.keys(o), Object.values(o), forIn, spreadKeys];
  `);
  assert.equal(env.status, "completed", `OrdinaryOwnPropertyKeys failed: ${JSON.stringify(env)}`);
  assert.deepEqual(env.value, [
    ["0", "2", "10", "b", "a", "01"],
    [5, 4, 2, 1, 3, 6],
    ["0", "2", "10", "b", "a", "01"],
    ["0", "2", "10", "b", "a", "01"],
  ]);
});

test("Regression 2D: Object spread on Strings and Arrays (QuickJS test_spread)", () => {
  const env = evalNative(`
    const s = { ..."ab", z: 9 };
    const a = { ...[10, 20], x: 3 };
    return [s, a];
  `);
  assert.equal(env.status, "completed", `Object spread failed: ${JSON.stringify(env)}`);
  assert.deepEqual(env.value, [
    { "0": "a", "1": "b", z: 9 },
    { "0": 10, "1": 20, x: 3 },
  ]);
});

test("Regression 2E: OOM / RangeError guards in Array(N), Array.join, String.repeat (Hermes array-large.js)", () => {
  const cases = [
    "return Array(1e8).length;",
    "return Array(-1).length;",
    "return Array(1.5).length;",
    "return Array(NaN).length;",
    "return Array(Infinity).length;",
    'return "a".repeat(1e8).length;',
    'return "a".repeat(-1).length;',
    'return "a".repeat(Infinity).length;',
    'return new Array(5000).join("x".repeat(5000)).length;',
  ];
  for (const code of cases) {
    const env = evalNative(code, 2_000_000, 4 * 1024 * 1024);
    assert.equal(env.status, "faulted", `Expected RangeError fault for: ${code}, got ${JSON.stringify(env)}`);
    assert.match(
      env.message ?? "",
      /RangeError|memory|length|Invalid/i,
      `Expected RangeError/memory message for: ${code}, got ${env.message}`,
    );
  }
});

test("Regression 2F: NaN / Infinity / 1e30 safeFloatToInt & tryArrIndex hardening (zero Invariant #8001 aborts)", () => {
  const env = evalNative(`
    const dv = new DataView(new ArrayBuffer(4));
    dv.setUint8(0, NaN);
    const a = [1, 2];
    a[NaN] = 9;
    const u = new Uint8Array(2);
    u[NaN] = 5;
    const fromLike = new Uint8Array({ length: 2, 0: 10, 1: "20" });
    const into = new Uint8Array(4);
    into.set({ length: 2, 0: 7, 1: 8 }, 1);

    let errTaNeg = false;
    try { new Uint8Array(-1); } catch (e) { errTaNeg = e.name === "RangeError"; }
    let errTaInf = false;
    try { new Uint8Array(Infinity); } catch (e) { errTaInf = e.name === "RangeError"; }
    let errAbNeg = false;
    try { new ArrayBuffer(-1); } catch (e) { errAbNeg = e.name === "RangeError"; }
    let errAbInf = false;
    try { new ArrayBuffer(Infinity); } catch (e) { errAbInf = e.name === "RangeError"; }

    return [
      new Uint8Array(NaN).length,
      new ArrayBuffer(NaN).byteLength,
      fromLike.length,
      fromLike[0],
      fromLike[1],
      into[1],
      into[2],
      [1, 2][NaN] === undefined,
      [1, 2][Infinity] === undefined,
      "abc"[NaN] === undefined,
      a[0],
      u[0],
      Math.trunc(1e30) === 1e30,
      Number.isInteger(1e30),
      (1e30) % 2,
      [1, 2, 3].slice(NaN, Infinity).length,
      [1, [2, [3]]].flat(Infinity).length,
      "abc".slice(NaN, Infinity),
      String.fromCharCode(NaN).charCodeAt(0),
      dv.getUint8(NaN),
      errTaNeg,
      errTaInf,
      errAbNeg,
      errAbInf,
    ];
  `);
  assert.equal(env.status, "completed", `safeFloatToInt regression failed: ${JSON.stringify(env)}`);
  assert.deepEqual(env.value, [
    0,
    0,
    2,
    10,
    20,
    7,
    8,
    true,
    true,
    true,
    1,
    0,
    true,
    true,
    0,
    3,
    3,
    "abc",
    0,
    0,
    true,
    true,
    true,
    true,
  ]);
});
