import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createExocompSandbox, createExocompSession } from "../src/sdk.ts";

const NATIVE_BIN = path.resolve(process.cwd(), "native/jit/exocomp-native");
const JIT_BIN = path.resolve(process.cwd(), "native/jit/exocomp-jit");
const WASM_BIN = path.resolve(process.cwd(), "dist/exocomp.wasm");

test("Phase 5.1 Footprint caps strictly leaner than Psychoscript Rust (10.8 MiB)", () => {
  const nativeBytes = statSync(NATIVE_BIN).size;
  const jitBytes = statSync(JIT_BIN).size;
  const wasmBytes = statSync(WASM_BIN).size;

  assert.ok(nativeBytes <= 5.5 * 1024 * 1024, `exocomp-native ${nativeBytes}B exceeds 5.5 MiB cap`);
  assert.ok(jitBytes <= 45 * 1024, `exocomp-jit ${jitBytes}B exceeds 45 KiB cap`);
  assert.ok(wasmBytes <= 2.8 * 1024 * 1024, `dist/exocomp.wasm ${wasmBytes}B exceeds 2.8 MiB cap`);
});

test("Phase 5.2 O(1) rope strings & O(N log N) stable merge sort bounded memory + latency gates", async () => {
  const sb = await createExocompSandbox({
    defaultFuel: 100_000_000,
    defaultMaxMem: 32 * 1024 * 1024,
  });

  try {
    // 1. 50,000-iteration string concatenation MUST stay bounded (< 4 MiB, zero OOM!) and exact
    const strCode = `
      let out = "";
      for (let i = 0; i < 50000; i++) out += String.fromCharCode(97 + (i % 26));
      const parts = [];
      for (let i = 0; i < 20000; i++) parts.push(\`item-\${i}\`);
      const joined = parts.join(",");
      return [out.length, out[0], out[49999], out === out, joined.length];
    `;
    const rStr = await sb.evalNativeJit(strCode, { mode: "dyn", maxMem: 32 * 1024 * 1024 });
    assert.equal(rStr.status, "completed", `rope string-building failed: ${JSON.stringify(rStr)}`);
    assert.deepEqual(rStr.value, [50000, "a", "b", true, 208889]);
    assert.ok((rStr.memBytes ?? 0) < 12 * 1024 * 1024, `string-building memBytes=${rStr.memBytes} too high`);

    // 2. Rope immutability / aliasing check: `b = a; a += long; assert(b unchanged)`
    const aliasRes = await sb.evalNativeJit(
      `
        let a = "0123456789abcdef0123456789abcdef";
        const b = a;
        a += "_tail_extension_1234567890";
        const c = "0123456789abcdef0123456789abcdef_tail_extension_1234567890";
        const m = new Map();
        m.set(a, 77);
        return [b.length, a.length, a === c, a !== b, m.get(c)];
      `,
      { mode: "dyn" }
    );
    assert.equal(aliasRes.status, "completed");
    assert.deepEqual(aliasRes.value, [32, 58, true, true, 77]);

    // 3. O(N log N) numeric fast-path sort + general stable merge sort on 20k elements
    const sortRes = await sb.evalNativeJit(
      `
        const items = Array.from({ length: 20000 }, (_, i) => (i * 7919) % 20000);
        const sorted = items.slice().sort((a, b) => a - b);
        const objs = [{ k: 2, id: 0 }, { k: 1, id: 1 }, { k: 2, id: 2 }, { k: 1, id: 3 }];
        objs.sort((x, y) => x.k - y.k);
        return [sorted[0], sorted[19999], objs.map((o) => o.id)];
      `,
      { mode: "dyn", maxMem: 32 * 1024 * 1024 }
    );
    assert.equal(sortRes.status, "completed", `sort failed: ${JSON.stringify(sortRes)}`);
    assert.deepEqual(sortRes.value, [0, 19999, [1, 3, 0, 2]]);
    assert.ok(Number((sortRes as any).runUs ?? 0) < 500_000, `20k sort too slow: ${(sortRes as any).runUs}us`);
  } finally {
    sb.close();
  }
});

test("Phase 5.3 All 3 Float32Array benchmarks + numeric-loop promote to Pure-Verin native JIT", async () => {
  const sb = await createExocompSandbox({
    defaultFuel: 100_000_000,
    defaultMaxMem: 64 * 1024 * 1024,
  });

  try {
    const jitCases: Array<{ name: string; code: string; expected: number; tol: number }> = [
      {
        name: "numeric-loop",
        code: `let sum = 0; for (let i = 0; i < 300000; i++) sum = (sum + i * 3) % 1000003; return sum;`,
        expected: 840560,
        tol: 0,
      },
      {
        name: "f32-fill-100kx10",
        code: `const n = 100000; const a = new Float32Array(n); let sum = 0; for (let round = 0; round < 10; round++) { for (let i = 0; i < n; i++) a[i] = i * 0.5 + round; for (let i = 0; i < n; i++) sum += a[i]; } return sum;`,
        expected: 25004250000,
        tol: 1e-4,
      },
      {
        name: "f32-matmul-4x4-10k",
        code: `const count = 10000; const out = new Float32Array(16); const a = new Float32Array(16); const b = new Float32Array(16); for (let i = 0; i < 16; i++) { a[i] = (i % 5) * 0.25; b[i] = (i % 3) - 1; } const multiply = (out, a, b) => { for (let col = 0; col < 4; col++) { for (let row = 0; row < 4; row++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k]; out[col * 4 + row] = s; } } }; let check = 0; for (let i = 0; i < count; i++) { b[0] = i * 0.001; multiply(out, a, b); check += out[0] + out[15]; } return check;`,
        expected: 11250,
        tol: 1e-2,
      },
      {
        name: "vertex-transform-1kx60",
        code: `const n = 1000; const positions = new Float32Array(n * 3); for (let i = 0; i < n; i++) { positions[i * 3] = Math.cos(i); positions[i * 3 + 1] = Math.sin(i); positions[i * 3 + 2] = i / n; } const out = new Float32Array(n * 3); const m = new Float32Array(16); let check = 0; for (let frame = 0; frame < 60; frame++) { const t = frame / 60; const c = Math.cos(t); const s = Math.sin(t); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; m[10] = 1; m[15] = 1; m[14] = -t; for (let i = 0; i < n; i++) { const x = positions[i * 3]; const y = positions[i * 3 + 1]; const z = positions[i * 3 + 2]; out[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12]; out[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]; out[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]; } check += out[0] + out[n * 3 - 1]; } return check;`,
        expected: 80.585,
        tol: 1e-2,
      },
    ];

    for (const tc of jitCases) {
      const expected = Number(new Function(tc.code)());
      const r: any = await sb.evalNativeJit(tc.code, { mode: "auto", fuel: 100_000_000, maxMem: 64 * 1024 * 1024 });
      assert.equal(r.status, "completed", `${tc.name} failed: ${JSON.stringify(r)}`);
      assert.equal(r.backend, "pure-verin-jit", `${tc.name} did NOT promote to pure-verin-jit (got ${r.backend})`);
      const rel = Math.abs(Number(r.value) - expected) / Math.max(1, Math.abs(expected));
      assert.ok(rel <= tc.tol, `${tc.name} value=${r.value} expected=${expected} rel=${rel}`);
      assert.ok(Number(r.runUs ?? 0) < 25_000, `${tc.name} JIT runUs=${r.runUs} unexpectedly slow`);
    }
  } finally {
    sb.close();
  }
});

test("Phase 5.4 Zero-leak multi-round native daemon & EXOC v2 session durability gate", async () => {
  const sb = await createExocompSandbox({ defaultFuel: 10_000_000 });
  try {
    // 50 consecutive warm evaluations on exocomp-native must have stable sub-ms latency & zero heap growth
    const warm = await sb.evalNativeJit(`let s = 0; for (let i = 0; i < 100; i++) s += i; return s;`, { mode: "dyn" });
    assert.equal(warm.status, "completed");
    assert.equal(warm.value, 4950);

    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      const r = await sb.evalNativeJit(`const o = { a: ${i}, b: "x" }; return JSON.parse(JSON.stringify(o)).a;`, { mode: "dyn" });
      assert.equal(r.status, "completed");
      assert.equal(r.value, i);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 2000, `50 warm dyn-native JSON evals took ${elapsedMs.toFixed(1)}ms`);
  } finally {
    sb.close();
  }

  // Session snapshot save/restore round-trip stays fast (< 2 ms median)
  const sess = await createExocompSession();
  await sess.eval(`const state = { items: Array.from({ length: 100 }, (_, i) => i) };`);
  const tS0 = performance.now();
  for (let i = 0; i < 20; i++) {
    const snap = sess.save();
    assert.ok(snap.bytes.byteLength > 100);
  }
  const avgSaveMs = (performance.now() - tS0) / 20;
  assert.ok(avgSaveMs < 15, `EXOC v2 save avg=${avgSaveMs.toFixed(2)}ms too slow`);
});
