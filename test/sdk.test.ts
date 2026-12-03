import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { createExocompPool, createExocompSandbox } from "../src/sdk.ts";

test("Exocomp Embedding SDK: eval, instantiateWasmAot, and multi-turn parallel runAgent with SPEC 5.2 capability gate", async () => {
  const sb = await createExocompSandbox({ engine: "fast" });
  try {
    // 1. Direct strict-TS eval + forbidden construct rejection
    const r1 = sb.eval("const fib = (n: number): number => n <= 1 ? n : fib(n - 1) + fib(n - 2); return fib(10);");
    assert.equal(r1.status, "completed");
    assert.equal(r1.value, 55);

    const rBad = sb.eval("eval('1 + 1')");
    assert.equal(rBad.status, "rejected");
    assert.equal(rBad.kind, "ForbiddenConstruct");

    // 2. Direct Phase 5 WASM AOT instantiation (including Float64Array linear memory!)
    const aot = await sb.instantiateWasmAot(`
      function sumSq(xs: Float64Array, n: number): number {
        let s: number = 0;
        for (let i: number = 0; i < n; i++) s += xs[i] * xs[i];
        return s;
      }
    `);
    assert.ok(aot.memory instanceof WebAssembly.Memory);
    const f64 = new Float64Array(aot.memory.buffer, 0, 4);
    f64.set([1, 2, 3, 4]);
    assert.equal(aot.exports.sumSq(0, 4), 30);

    // 3. Automatic multi-turn Code Mode `runAgent` with SPEC 5.3.2 parallel Promise.all batching
    const callLog: string[] = [];
    const agentCode = `
      const [price, tax] = await Promise.all([
        tools.pricing.getBase("SKU-1"),
        tools.pricing.getTaxRate("CA"),
      ]);
      const receipt = await tools.ledger.record(price * (1 + tax));
      return { total: price * (1 + tax), receipt };
    `;
    const agentRes = await sb.runAgent(agentCode, {
      "pricing.getBase": async (sku: string) => {
        callLog.push(`base:${sku}`);
        return 100;
      },
      "pricing.getTaxRate": async (region: string) => {
        callLog.push(`tax:${region}`);
        return 0.08;
      },
      "ledger.record": async (amount: number) => {
        callLog.push(`rec:${amount}`);
        return `OK-${amount}`;
      },
    });
    assert.equal(agentRes.status, "completed");
    assert.equal(agentRes.turns, 2);
    assert.equal(agentRes.toolCalls, 3);
    assert.equal(agentRes.snapshots.length, 2);
    assert.deepEqual(agentRes.value, { total: 108, receipt: "OK-108" });
    assert.deepEqual(callLog, ["base:SKU-1", "tax:CA", "rec:108"]);

    // 4. SPEC 5.2 pre-execution static capability gate denies unauthorized tools BEFORE executing!
    let executed = false;
    const denied = await sb.runAgent(
      `const x = await tools.safe.ping(); const y = await tools.admin.dropDb(); return [x, y];`,
      {
        "safe.ping": () => {
          executed = true;
          return "pong";
        },
      },
    );
    assert.equal(denied.status, "rejected");
    assert.equal(denied.kind, "UnauthorizedTool");
    assert.deepEqual(denied.deniedTools, ["admin.dropDb"]);
    assert.equal(executed, false, "No host tool may run if static capability audit fails!");

    // 5. Hybrid Tier 1 AOT (with content-addressed cache) + Sound Tier 0 fallback (`evalHybrid`)
    const fibCode = `
      function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); }
      return fib(22);
    `;
    const hybNum = await sb.evalHybrid(fibCode);
    assert.equal(hybNum.status, "completed");
    assert.equal(hybNum.tier, 1);
    assert.equal(hybNum.value, 17711);
    assert.equal(hybNum.aotCacheHit, false);
    assert.ok((hybNum.aotBytes ?? 0) > 64);

    const hybNumCached = await sb.evalHybrid(fibCode);
    assert.equal(hybNumCached.status, "completed");
    assert.equal(hybNumCached.tier, 1);
    assert.equal(hybNumCached.value, 17711);
    assert.equal(hybNumCached.aotCacheHit, true);

    const hybDyn = await sb.evalHybrid(`const o = { msg: "hello" }; return o.msg + "!";`);
    assert.equal(hybDyn.status, "completed");
    assert.equal(hybDyn.tier, 0);
    assert.equal(hybDyn.value, "hello!");

    const hybBad = await sb.evalHybrid(`eval("1+1")`);
    assert.equal(hybBad.status, "rejected");
    assert.equal(hybBad.kind, "ForbiddenConstruct");

    // 6. Batch execution & runtime observability stats (`evalBatch` & `stats`)
    const batch = await sb.evalBatch(
      [
        "let s: number = 0; for (let i: number = 1; i <= 20; i++) s += i; return s;",
        "return 'ok-' + (3 * 7);",
      ],
      { hybrid: true },
    );
    assert.equal(batch.length, 2);
    assert.equal(batch[0]!.value, 210);
    assert.equal((batch[0] as any).tier, 1);
    assert.equal(batch[1]!.value, "ok-21");
    assert.equal((batch[1] as any).tier, 0);

    const st = sb.stats();
    assert.ok(st.totalEvals >= 7);
    assert.ok(st.tier1Evals >= 3);
    assert.ok(st.tier0Evals >= 4);
    assert.ok(st.aotCacheHits >= 1);
    assert.ok(st.aotCacheSize >= 3);
    assert.ok(st.totalFuel > 0);

    // 7. Auto-growing linear-memory TypedArray allocators on WasmAotInstance
    const vecInst = await sb.instantiateWasmAot(`
      function l2(a: Float32Array, b: Float32Array, n: number): number {
        let s: number = 0;
        for (let i: number = 0; i < n; i++) s += (a[i] - b[i]) * (a[i] - b[i]);
        return s;
      }
    `);
    const aBuf = vecInst.allocFloat32([1, 2, 3, 4, 5, 6, 7, 8]);
    const bBuf = vecInst.allocFloat32([2, 4, 6, 8, 10, 12, 14, 16]);
    assert.equal(vecInst.exports.l2(aBuf.ptr, bBuf.ptr, 8), 204);
    vecInst.resetAlloc();
    const cBuf = vecInst.allocFloat64([10, 20]);
    assert.equal(cBuf.ptr, 0);
    assert.equal(cBuf.view[1], 20);

    // 8. Runnable quickstart examples under examples/ execute cleanly end-to-end
    const ex1 = JSON.parse(
      execFileSync(process.execPath, [resolve("examples/agent-code-mode.ts")], { encoding: "utf8" }).trim(),
    );
    assert.equal(ex1.status, "completed");
    assert.deepEqual(ex1.value, { sku: "SKU-EXO-9", discount: 0.1, total: 243 });
    assert.equal(ex1.toolCalls, 3);

    const ex2 = JSON.parse(
      execFileSync(process.execPath, [resolve("examples/simd-vector-search.ts")], { encoding: "utf8" }).trim(),
    );
    assert.equal(ex2.simd, true);
    assert.equal(ex2.nearest, "docB");
    assert.equal(ex2.distB, 24);

    // 9. SDK `sandbox.dts()` ambient tool declaration generator
    const dtsRes = sb.dts("const a = await tools.search.vector('q'); return a;");
    assert.equal(dtsRes.status, "completed");
    assert.deepEqual(dtsRes.tools, ["search.vector"]);
    assert.match(dtsRes.dts, /readonly vector:/);

    // 10. SDK `sandbox.compileKernel()` auto-marshaling JS TypedArrays + in-place writeback + self-alias + zero-copy
    const kern = await sb.compileKernel(`
      function dot(a: Float64Array, b: Float64Array, n: number): number {
        let s: number = 0;
        for (let i: number = 0; i < n; i++) s += a[i] * b[i];
        return s;
      }
      function addI32(y: Int32Array, x: Int32Array, n: number): number {
        for (let i: number = 0; i < n; i++) y[i] += x[i];
        return y[n - 1];
      }
    `);
    const jsA = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const jsB = new Float64Array([8, 7, 6, 5, 4, 3, 2, 1]);
    assert.equal(kern.fns.dot(jsA, jsB, 8), 120);
    assert.equal(kern.call("dot", jsA, jsB, 8), 120);
    // In-place mutation writeback on plain JS Int32Array
    const jsY = new Int32Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const jsX = new Int32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(kern.fns.addI32(jsY, jsX, 8), 88);
    assert.deepEqual(Array.from(jsY), [11, 22, 33, 44, 55, 66, 77, 88]);
    // Self-aliasing on plain JS Int32Array: y[i] += y[i] doubles every element
    assert.equal(kern.fns.addI32(jsX, jsX, 8), 16);
    assert.deepEqual(Array.from(jsX), [2, 4, 6, 8, 10, 12, 14, 16]);
    // Zero-copy path when passed WASM-backed views from allocFloat64
    const zA = kern.allocFloat64([2, 3, 4, 5]);
    const zB = kern.allocFloat64([10, 10, 10, 10]);
    assert.equal(kern.fns.dot(zA.view, zB.view, 4), 140);

    // 11. SDK `sandbox.explain()` Tier 1 AOT/SIMD + Tier 0 fallback advisor
    const expRep = sb.explain(`
      function toLower(b: Uint8Array, n: number): number {
        for (let i: number = 0; i < n; i++) { if (b[i] >= 65 && b[i] <= 90) b[i] += 32; }
        return n;
      }
      function fmt(s: string): string { return s.trim(); }
    `);
    assert.equal(expRep.status, "completed");
    assert.equal(expRep.tier1Functions[0].name, "toLower");
    assert.equal(expRep.tier1Functions[0].simd, true);
    assert.equal(expRep.tier0Fallbacks[0].name, "fmt");
    assert.ok(expRep.tier0Fallbacks[0].hint.length > 10);

    // 11b. SDK `explain()` + `evalHybrid()` on zero-annotation local TypedArray SIMD script (repeated calls stay zero-init!)
    const localSimdSrc = `const a = new Float32Array(256); let pre = 0; for (let i = 0; i < a.length; i++) pre += a[i]; for (let i = 0; i < a.length; i++) a[i] = 3.0; let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i]; return pre + sum;`;
    const expMain = sb.explain(localSimdSrc);
    assert.equal(expMain.status, "completed");
    assert.equal(expMain.hasMain, true);
    assert.equal(expMain.mainSimd, true);
    assert.equal(expMain.usesMemory, true);
    const h1 = await sb.evalHybrid(localSimdSrc);
    const h2 = await sb.evalHybrid(localSimdSrc);
    assert.equal(h1.status, "completed");
    assert.equal(h1.tier, 1);
    assert.equal(h1.value, 768);
    assert.equal(h2.status, "completed");
    assert.equal(h2.tier, 1);
    assert.equal(h2.value, 768);

    // 11c. SDK `sandbox.profile()` unified Tier 0 + Tier 1 AOT/SIMD profiling
    const profRes = await sb.profile(
      `const u = new Uint8Array(256); for (let i = 0; i < u.length; i++) u[i] = 2; let s = 0; for (const b of u) s += b; return s;`,
      { iters: 3 },
    );
    assert.equal(profRes.status, "completed");
    assert.equal(profRes.caps, "none");
    assert.equal(profRes.value, 512);
    assert.ok(profRes.tier0.fuelUsed > 0);
    assert.equal(profRes.tier1.eligible, true);
    assert.equal(profRes.tier1.simd, true);
    assert.equal(profRes.tier1.value, 512);

    // 12. SDK `runAgent()` lifecycle hooks (`onToolCall`, `onTurn`) & cooperative `AbortSignal` / `timeoutMs`
    const toolEvents: Array<{ name: string; turn: number }> = [];
    const turnEvents: Array<{ turn: number; toolCalls: number; hasSnap: boolean }> = [];
    const hooked = await sb.runAgent(
      `
        const [a, b] = await Promise.all([tools.math.inc(10), tools.math.inc(20)]);
        const c = await tools.math.inc(a + b);
        return c;
      `,
      { "math.inc": async (x: number) => x + 1 },
      {
        onToolCall: (e) => toolEvents.push({ name: e.name, turn: e.turn }),
        onTurn: (t) => turnEvents.push({ turn: t.turn, toolCalls: t.toolCalls, hasSnap: Boolean(t.snapshot) }),
      },
    );
    assert.equal(hooked.status, "completed");
    assert.equal(hooked.value, 33);
    assert.equal(toolEvents.length, 3);
    assert.deepEqual(
      turnEvents.map((t) => [t.turn, t.toolCalls, t.hasSnap]),
      [
        [1, 2, true],
        [2, 1, true],
      ],
    );

    // Pre-aborted AbortSignal returns status: "aborted" cleanly without running turns
    const ac = new AbortController();
    ac.abort("cancelled-by-caller");
    const preAborted = await sb.runAgent("return await tools.math.inc(1);", { "math.inc": async (x: number) => x + 1 }, { signal: ac.signal });
    assert.equal(preAborted.status, "aborted");
    assert.equal(preAborted.turns, 0);

    // Cooperative timeoutMs aborts a stalled host tool handler cleanly
    const tAbort0 = performance.now();
    const timedOut = await sb.runAgent(
      "return await tools.net.slow();",
      { "net.slow": () => new Promise((r) => setTimeout(() => r(1), 2000)) },
      { timeoutMs: 40 },
    );
    assert.equal(timedOut.status, "aborted");
    assert.equal(timedOut.kind, "Aborted");
    assert.ok(performance.now() - tAbort0 < 500, "timeoutMs should abort promptly without waiting for 2s tool");

    // 13. SDK `runAgent()` structured `toolTrace`, `toolRetries` recovery & per-tool `toolTimeoutMs`
    let flakyCount = 0;
    const retried = await sb.runAgent(
      "return await tools.api.flaky('k1');",
      {
        "api.flaky": async (key: string) => {
          flakyCount += 1;
          if (flakyCount < 3) throw new Error(`transient-${flakyCount}`);
          return `ok:${key}`;
        },
      },
      { toolRetries: 2, retryDelayMs: 5 },
    );
    assert.equal(retried.status, "completed");
    assert.equal(retried.value, "ok:k1");
    assert.equal(retried.toolTrace.length, 1);
    assert.equal(retried.toolTrace[0].ok, true);
    assert.equal(retried.toolTrace[0].attempts, 3);
    assert.equal(retried.toolTrace[0].name, "api.flaky");
    assert.ok(retried.toolTrace[0].durationMs >= 0);

    // Per-tool `toolTimeoutMs` surfaces cleanly to isolate try/catch & records error in `toolTrace`
    const perToolTimeout = await sb.runAgent(
      `
        try {
          await tools.api.hang();
          return "no-timeout";
        } catch (e) {
          return "caught:" + String(e);
        }
      `,
      { "api.hang": () => new Promise((r) => setTimeout(() => r("late"), 500)) },
      { toolTimeoutMs: 25, toolRetries: 0 },
    );
    assert.equal(perToolTimeout.status, "completed");
    assert.match(String(perToolTimeout.value), /timed out/i);
    assert.equal(perToolTimeout.toolTrace.length, 1);
    assert.equal(perToolTimeout.toolTrace[0].ok, false);
    assert.equal(perToolTimeout.toolTrace[0].attempts, 1);
    assert.match(String(perToolTimeout.toolTrace[0].error), /timed out/i);

    // Idempotent close
    sb.close();
  } finally {
    sb.close();
  }
});

test("Exocomp Isolate Pool: createExocompPool bounded concurrency, evalAll hybrid, concurrent runAgent, stats, and close", async () => {
  const pool = await createExocompPool({ size: 2 });
  try {
    assert.equal(pool.size, 2);
    assert.equal(pool.mode, "fast");

    // Bounded-concurrency evalAll with hybrid Tier 1 WASM AOT (preserves exact input order)
    const scripts = [
      "return 10 + 1;",
      "function sq(x) { return x * x; } return sq(9);",
      "const xs = [1, 2, 3, 4]; return xs.reduce((a, b) => a + b, 0);",
      "const a = new Float32Array(128); for (let i = 0; i < a.length; i++) a[i] = 2.0; let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s;",
    ];
    const batch = await pool.evalAll(scripts, { hybrid: true });
    assert.deepEqual(
      batch.map((r) => [r.status, r.value]),
      [
        ["completed", 11],
        ["completed", 81],
        ["completed", 10],
        ["completed", 256],
      ],
    );
    assert.equal((batch[1] as any).tier, 1);
    assert.equal((batch[3] as any).tier, 1);

    // 5 concurrent async runAgent tasks on a 2-worker pool -> peakConcurrency stays <= 2 & all 5 complete!
    let inFlight = 0;
    let maxInFlight = 0;
    const agentRuns = await pool.runAgentAll(
      [1, 2, 3, 4, 5].map((id) => ({
        code: `const v = await tools.svc.fetch(${id}); return v * 10;`,
        handlers: {
          "svc.fetch": async (k: number) => {
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            await new Promise((r) => setTimeout(r, 15));
            inFlight -= 1;
            return k + 1;
          },
        },
      })),
    );
    assert.deepEqual(
      agentRuns.map((r) => [r.status, r.value]),
      [
        ["completed", 20],
        ["completed", 30],
        ["completed", 40],
        ["completed", 50],
        ["completed", 60],
      ],
    );
    assert.equal(maxInFlight, 2, "pool must cap concurrent active workers at size=2");

    const st = pool.stats();
    assert.equal(st.size, 2);
    assert.equal(st.busy, 0);
    assert.equal(st.idle, 2);
    assert.equal(st.queued, 0);
    assert.equal(st.totalTasks, 9);
    assert.equal(st.peakConcurrency, 2);
    assert.ok(st.tier1Evals >= 2);
    assert.equal(st.closed, false);

    const poolProf = await pool.profile("const p = { x: 10, y: 32 }; const { x, y } = p; return x + y;", { iters: 2 });
    assert.equal(poolProf.status, "completed");
    assert.equal(poolProf.value, 42);
    assert.equal(poolProf.tier1.eligible, true);

    pool.close();
    assert.equal(pool.stats().closed, true);
    await assert.rejects(() => pool.eval("return 1;"), /closed/i);
  } finally {
    pool.close();
  }
});
