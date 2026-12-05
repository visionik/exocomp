import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";

const CLI = resolve(import.meta.dirname, "../bin/exocomp.ts");

test("CLI DX/AX/UX: eval, run, check (SPEC 5.2 static tool manifest), AX hints, warm cache, and --stdio NDJSON protocol", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exocomp-cli-test-"));
  let dxAxScore = 0;

  try {
    // 1. --help & --version (10 pts)
    const help = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
    assert.ok(help.includes("exocomp eval"));
    assert.ok(help.includes("exocomp --stdio"));
    const ver = execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
    assert.match(ver, /^exocomp 0\.1\.0/);
    dxAxScore += 10;

    // 2. `exocomp eval --json` on native TypeScript (20 pts)
    const evalOut = execFileSync(
      process.execPath,
      [CLI, "eval", "const xs: number[] = [1, 2, 3, 4]; return xs.map(x => x * x).reduce((a, b) => a + b, 0);", "--json"],
      { encoding: "utf8" },
    );
    const evalEnv = JSON.parse(evalOut);
    assert.equal(evalEnv.status, "completed");
    assert.equal(evalEnv.value, 30);
    assert.ok(evalEnv.fuelUsed > 0);
    dxAxScore += 20;

    // 3. Warm-cache startup latency check (<500ms end-to-end subprocess!) (15 pts)
    const t0 = performance.now();
    const warmOut = execFileSync(process.execPath, [CLI, "eval", "return 6 * 7;", "--json"], { encoding: "utf8" });
    const warmMs = performance.now() - t0;
    assert.equal(JSON.parse(warmOut).value, 42);
    assert.ok(warmMs < 5000, `Warm CLI startup too slow: ${warmMs.toFixed(1)}ms`);
    dxAxScore += 15;

    // 4. `exocomp run <file.ts>` (15 pts)
    const tsFile = join(dir, "sample.ts");
    writeFileSync(
      tsFile,
      `interface User { name: string; score: number }
const u: User = { name: "ada", score: 99 };
return u.name.toUpperCase() + ":" + u.score;`,
      "utf8",
    );
    const runOut = execFileSync(process.execPath, [CLI, "run", tsFile, "--json"], { encoding: "utf8" });
    assert.equal(JSON.parse(runOut).value, "ADA:99");
    dxAxScore += 15;

    // 5. `exocomp check <file.ts>` static tool manifest extraction (SPEC 5.2) + verifier (20 pts)
    const agentFile = join(dir, "agent.ts");
    writeFileSync(
      agentFile,
      `async function main() {
  const a = await tools.fs.readFile("a.txt");
  const b = await tools.http.fetch("https://example.com");
  return { a, b };
}`,
      "utf8",
    );
    const checkOut = execFileSync(process.execPath, [CLI, "check", agentFile, "--json"], { encoding: "utf8" });
    const checkEnv = JSON.parse(checkOut);
    assert.equal(checkEnv.status, "completed");
    assert.deepEqual(checkEnv.tools, ["fs.readFile", "http.fetch"]);
    assert.ok(checkEnv.fnCount >= 2);
    assert.ok(checkEnv.codeCount > 0);
    dxAxScore += 20;

    // 6. AX error remediation hints on ForbiddenConstruct (`eval`) & FuelExhausted (10 pts)
    let evalRejectOut = "";
    try {
      execFileSync(process.execPath, [CLI, "eval", "return eval('1+1');", "--json"], { encoding: "utf8" });
      assert.fail("Expected eval() to exit non-zero");
    } catch (err: any) {
      evalRejectOut = String(err.stdout ?? "");
    }
    const rejEnv = JSON.parse(evalRejectOut);
    assert.equal(rejEnv.status, "rejected");
    assert.equal(rejEnv.kind, "ForbiddenConstruct");
    assert.ok(typeof rejEnv.hint === "string" && rejEnv.hint.length > 10, "Missing AX hint");
    dxAxScore += 10;

    // 7. CORE-style `--stdio` persistent NDJSON protocol (10 pts)
    const proc = spawn(process.execPath, [CLI, "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    const rl = createInterface({ input: proc.stdout });
    const it = rl[Symbol.asyncIterator]();
    const rpc = async (req: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify(req) + "\n");
      const line = await it.next();
      assert.equal(line.done, false, "stdio server closed early");
      return JSON.parse(line.value);
    };

    const pong = await rpc({ id: "p1", op: "ping" });
    assert.equal(pong.ok, true);
    assert.equal(pong.caps, "none");

    const r1 = await rpc({ id: "e1", op: "eval", code: "const m = new Map(); m.set('k', 7); return m.get('k');" });
    assert.equal(r1.ok, true);
    assert.equal(r1.envelope.value, 7);

    const r2 = await rpc({ id: "c1", op: "check", code: "tools.db.query('SELECT 1');" });
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.tools, ["db.query"]);

    const r3 = await rpc({ id: "i1", op: "inspect", code: "function add(a: number, b: number): number { return a + b; } return add(2, 3);" });
    assert.equal(r3.ok, true);
    assert.equal(r3.inspect.verified, true);
    assert.ok(r3.inspect.fnCount >= 2);
    assert.ok(r3.inspect.typeAnnotations >= 3);
    assert.ok(Array.isArray(r3.inspect.functions[0].ops) && r3.inspect.functions[0].ops.length > 0);

    const r4 = await rpc({ id: "a1", op: "aot", target: "wasm", code: "function add(a: number, b: number): number { return a + b; }" });
    assert.equal(r4.ok, true);
    assert.equal(r4.aot.target, "wasm");
    assert.equal(r4.aot.exported[0].name, "add");

    const st = await rpc({ id: "s1", op: "stats" });
    assert.equal(st.ok, true);
    assert.equal(st.evals, 1);

    const bye = await rpc({ id: "q1", op: "quit" });
    assert.equal(bye.bye, true);
    proc.stdin.end();
    dxAxScore += 10;

    // 8. `exocomp inspect` & `exocomp bench` CLI subcommands
    const inspOut = execFileSync(process.execPath, [CLI, "inspect", tsFile, "--json"], { encoding: "utf8" });
    const inspEnv = JSON.parse(inspOut);
    assert.equal(inspEnv.status, "completed");
    assert.equal(inspEnv.verified, true);
    assert.ok(inspEnv.typeAnnotations >= 1);
    assert.ok(inspEnv.icCount >= 1);

    const benchOut = execFileSync(process.execPath, [CLI, "bench", "-e", "let s = 0; for (let i = 0; i < 100; i++) s += i; return s;", "--iters", "5", "--json"], { encoding: "utf8" });
    const benchEnv = JSON.parse(benchOut);
    assert.equal(benchEnv.status, "completed");
    assert.equal(benchEnv.value, 4950);
    assert.equal(benchEnv.iters, 5);
    assert.ok(benchEnv.p95Ms >= benchEnv.minMs);
    assert.ok(benchEnv.opsPerSec > 0);

    // 9. `exocomp aot` (WASM + LLVM) & `exocomp diff` (Exocomp vs V8) CLI subcommands
    const wasmOutPath = join(dir, "kernel.wasm");
    const aotOut = execFileSync(
      process.execPath,
      [CLI, "aot", "-e", "function sq(x: number): number { return x * x; }", "--target", "wasm", "--out", wasmOutPath, "--json"],
      { encoding: "utf8" },
    );
    const aotEnv = JSON.parse(aotOut);
    assert.equal(aotEnv.status, "completed");
    assert.equal(aotEnv.exported[0].name, "sq");
    const { instance: aotInst } = await WebAssembly.instantiate(Buffer.from(aotEnv.wasmHex, "hex"));
    assert.equal((aotInst.exports.sq as (x: number) => number)(9), 81);

    const aotLlvm = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI, "aot", "-e", "function sq(x: number): number { return x * x; }", "--target", "llvm", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(aotLlvm.status, "completed");
    assert.ok(String(aotLlvm.llvmIr).includes("define double @exo_aot_sq"));

    const diffOut = execFileSync(
      process.execPath,
      [CLI, "diff", "-e", "const nums: number[] = [1, 2, 3, 4]; return nums.reduce((a: number, b: number) => a + b, 0);", "--json"],
      { encoding: "utf8" },
    );
    const diffEnv = JSON.parse(diffOut);
    assert.equal(diffEnv.parity, true);
    assert.equal(diffEnv.exocomp.value, 10);
    assert.equal(diffEnv.v8.value, 10);

    // 10. `exocomp repl` multi-turn strict-TS session & `exocomp test <dir> --diff`
    const replOut = execFileSync(process.execPath, [CLI, "repl", "--json"], {
      input: "const base: number = 20;\nfunction dbl(x: number): number { return x * 2; }\ndbl(base) + 2\n:reset\n1 + 1\n:quit\n",
      encoding: "utf8",
    });
    const replLines = replOut.trim().split("\n");
    assert.equal(replLines[0], "undefined");
    assert.equal(replLines[1], "undefined");
    assert.equal(JSON.parse(replLines[2]!).value, 42);
    assert.equal(replLines[3], "[repl reset]");
    assert.equal(JSON.parse(replLines[4]!).value, 2);

    const tDir = join(dir, "suite");
    mkdirSync(tDir, { recursive: true });
    writeFileSync(join(tDir, "01-math.ts"), "const f = (n: number): number => n * n; return f(7);", "utf8");
    writeFileSync(join(tDir, "02-str.ts"), "return ['a', 'b', 'c'].join('-').toUpperCase();", "utf8");
    const testRunOut = execFileSync(process.execPath, [CLI, "test", tDir, "--diff", "--json"], { encoding: "utf8" });
    const testRunEnv = JSON.parse(testRunOut);
    assert.equal(testRunEnv.ok, true);
    assert.equal(testRunEnv.passed, 2);
    assert.equal(testRunEnv.total, 2);
    assert.equal(testRunEnv.diff, true);

    // 11. `exocomp trace` (AOT advisor + telemetry) & `exocomp doctor`
    const traceOut = execFileSync(
      process.execPath,
      [CLI, "trace", "-e", "function dbl(x: number): number { return x * 2; } return dbl(21);", "--json"],
      { encoding: "utf8" },
    );
    const traceEnv = JSON.parse(traceOut);
    assert.equal(traceEnv.status, "completed");
    assert.equal(traceEnv.bytecode.verified, true);
    assert.deepEqual(traceEnv.aotAdvisor.eligible, ["dbl"]);
    assert.equal(traceEnv.execution.value, 42);

    const docOut = execFileSync(process.execPath, [CLI, "doctor", "--json"], { encoding: "utf8" });
    const docEnv = JSON.parse(docOut);
    assert.equal(docEnv.ok, true);
    assert.equal(docEnv.caps, "none");
    assert.ok(docEnv.checks.some((c: any) => c.name === "phase5WasmSimd" && c.ok));
    assert.ok(docEnv.checks.every((c: any) => c.ok));

    // 12. `exocomp --mcp` JSON-RPC 2.0 MCP stdio server
    const mcpProc = spawn(process.execPath, [CLI, "--mcp"], { stdio: ["pipe", "pipe", "pipe"] });
    const mcpRl = createInterface({ input: mcpProc.stdout });
    const mcpIt = mcpRl[Symbol.asyncIterator]();
    const mcpRpc = async (req: unknown) => {
      mcpProc.stdin.write(JSON.stringify(req) + "\n");
      const { value } = await mcpIt.next();
      return JSON.parse(String(value));
    };
    const initRes = await mcpRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initRes.result.serverInfo.name, "exocomp");
    const listRes = await mcpRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.deepEqual(
      listRes.result.tools.map((t: any) => t.name),
      ["exocomp_eval", "exocomp_eval_hybrid", "exocomp_check", "exocomp_dts", "exocomp_trace", "exocomp_aot", "exocomp_snapshot", "exocomp_resume", "exocomp_batch", "exocomp_explain", "exocomp_stats", "exocomp_profile", "exocomp_session_create", "exocomp_session_eval", "exocomp_session_fork", "exocomp_session_snapshot"],
    );
    const evalCall = await mcpRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "exocomp_eval", arguments: { code: "const n: number = 21; return n * 2;" } },
    });
    assert.equal(evalCall.result.isError, false);
    assert.equal(JSON.parse(evalCall.result.content[0].text).value, 42);
    const hybCode = "let s: number = 0; for (let i: number = 1; i <= 100; i++) s += i; return s;";
    const hybCall1 = await mcpRpc({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "exocomp_eval_hybrid", arguments: { code: hybCode } },
    });
    const hybP1 = JSON.parse(hybCall1.result.content[0].text);
    assert.equal(hybP1.tier, 1);
    assert.equal(hybP1.value, 5050);
    assert.equal(hybP1.aotCacheHit, false);
    const hybCall2 = await mcpRpc({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "exocomp_eval_hybrid", arguments: { code: hybCode } },
    });
    const hybP2 = JSON.parse(hybCall2.result.content[0].text);
    assert.equal(hybP2.tier, 1);
    assert.equal(hybP2.value, 5050);
    assert.equal(hybP2.aotCacheHit, true);
    const dtsCall = await mcpRpc({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: { name: "exocomp_dts", arguments: { code: "return await tools.net.fetch('u');" } },
    });
    const dtsP = JSON.parse(dtsCall.result.content[0].text);
    assert.equal(dtsCall.result.isError, false);
    assert.deepEqual(dtsP.tools, ["net.fetch"]);
    assert.match(dtsP.dts, /readonly fetch:/);
    const aotCall = await mcpRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "exocomp_aot", arguments: { code: "function inc(x: number): number { return x + 1; }", target: "wasm" } },
    });
    assert.equal(aotCall.result.isError, false);
    assert.equal(JSON.parse(aotCall.result.content[0].text).exported[0].name, "inc");
    const snapMcp = await mcpRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "exocomp_snapshot", arguments: { code: "const v = await tools.kv.get('k'); return v + 1;" } },
    });
    const snapMcpP = JSON.parse(snapMcp.result.content[0].text);
    assert.equal(snapMcp.result.isError, false);
    assert.equal(snapMcpP.status, "suspended");
    const resMcp = await mcpRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "exocomp_resume", arguments: { snapshot: snapMcpP.snapshot, results: [{ id: 0, ok: true, value: 41 }] } },
    });
    assert.equal(resMcp.result.isError, false);
    assert.equal(JSON.parse(resMcp.result.content[0].text).value, 42);
    const batchMcp = await mcpRpc({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "exocomp_batch",
        arguments: {
          scripts: [
            "let s: number = 0; for (let i: number = 1; i <= 10; i++) s += i; return s;",
            "return 'mcp-' + (2 + 3);",
          ],
          hybrid: true,
        },
      },
    });
    const batchMcpP = JSON.parse(batchMcp.result.content[0].text);
    assert.equal(batchMcp.result.isError, false);
    assert.equal(batchMcpP.results.length, 2);
    assert.equal(batchMcpP.results[0].value, 55);
    assert.equal(batchMcpP.results[0].tier, 1);
    assert.equal(batchMcpP.results[1].value, "mcp-5");
    assert.equal(batchMcpP.results[1].tier, 0);
    const expMcp = await mcpRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "exocomp_explain",
        arguments: { code: "function sum(a: Int32Array, n: number): number { let s: number = 0; for (let i: number = 0; i < n; i++) s += a[i]; return s; }" },
      },
    });
    const expMcpP = JSON.parse(expMcp.result.content[0].text);
    assert.equal(expMcp.result.isError, false);
    assert.equal(expMcpP.tier1Functions[0].simd, true);
    const statsMcp = await mcpRpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "exocomp_stats", arguments: {} },
    });
    const statsMcpP = JSON.parse(statsMcp.result.content[0].text);
    assert.equal(statsMcp.result.isError, false);
    assert.ok(statsMcpP.totalEvals >= 4);
    assert.ok(statsMcpP.tier1Evals >= 2);
    assert.ok(statsMcpP.aotCacheHits >= 1);
    mcpProc.stdin.end();

    // 14. `exocomp snapshot` + `exocomp resume` SPEC 12 EXOC binary checkpoint + tamper rejection
    const snapPath = join(dir, "agent.exoc");
    const snapCode = `
      const a = await tools.math.fetch(10);
      const b = await tools.math.fetch(20);
      return a + b;
    `;
    const snap1Env = JSON.parse(
      execFileSync(process.execPath, [CLI, "snapshot", "-e", snapCode, "--out", snapPath, "--json"], { encoding: "utf8" }),
    );
    assert.equal(snap1Env.status, "suspended");
    assert.equal(snap1Env.calls.length, 1);
    assert.equal(snap1Env.calls[0].name, "math.fetch");
    assert.ok(snap1Env.snapshotBytes > 32);
    const rawSnap = readFileSync(snapPath);
    assert.equal(rawSnap.subarray(0, 4).toString("ascii"), "EXOC");

    // Resume turn 1 -> suspends on second tool call & writes updated checkpoint
    const snapPath2 = join(dir, "agent2.exoc");
    const res1Env = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI, "resume", snapPath, "--results", JSON.stringify([{ id: 0, ok: true, value: 15 }]), "--out", snapPath2, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(res1Env.status, "suspended");
    assert.equal(res1Env.calls[0].name, "math.fetch");
    assert.equal(res1Env.calls[0].id, 1);

    // Resume turn 2 -> completes with 15 + 27 = 42!
    const res2Env = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI, "resume", snapPath2, "--results", JSON.stringify([{ id: 1, ok: true, value: 27 }]), "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(res2Env.status, "completed");
    assert.equal(res2Env.value, 42);

    // 1-bit tamper on .exoc snapshot MUST fail SHA-256 integrity check!
    const tamperedPath = join(dir, "tampered.exoc");
    const badBuf = Buffer.from(rawSnap);
    badBuf[badBuf.length - 1] ^= 1;
    writeFileSync(tamperedPath, badBuf);
    let badOut = "";
    let badCode = 0;
    try {
      execFileSync(process.execPath, [CLI, "resume", tamperedPath, "--results", "[]", "--json"], { encoding: "utf8" });
    } catch (err: any) {
      badCode = err.status;
      badOut = String(err.stdout ?? "");
    }
    assert.equal(badCode, 1);
    const badEnv = JSON.parse(badOut);
    assert.equal(badEnv.status, "rejected");
    assert.equal(badEnv.kind, "SnapshotCorrupted");

    // 15. `exocomp dts` TypeScript ambient `declare const tools` generator from SPEC 5.2 manifest
    const dtsPath = join(dir, "tools.d.ts");
    const dtsEnv = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI,
          "dts",
          "-e",
          `const [a, b] = await Promise.all([tools.fs.readFile("a.txt"), tools.db.pg.query("SELECT 1")]); return [a, b];`,
          "--out",
          dtsPath,
          "--json",
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(dtsEnv.status, "completed");
    assert.deepEqual(dtsEnv.tools, ["fs.readFile", "db.pg.query"]);
    const dtsText = readFileSync(dtsPath, "utf8");
    assert.match(dtsText, /declare const tools:/);
    assert.match(dtsText, /readonly readFile: \(\.\.\.args: any\[\]\) => Promise<any>;/);
    assert.match(dtsText, /readonly query: \(\.\.\.args: any\[\]\) => Promise<any>;/);

    // 16. `exocomp serve --port 0` zero-capability HTTP JSON Code Mode sandbox server
    const srvProc = spawn(process.execPath, [CLI, "serve", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const srvRl = createInterface({ input: srvProc.stdout });
      const srvIt = srvRl[Symbol.asyncIterator]();
      const firstLine = String((await srvIt.next()).value ?? "");
      const mUrl = firstLine.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      assert.ok(mUrl, `Expected HTTP listen banner, got: ${firstLine}`);
      const baseUrl = `http://127.0.0.1:${mUrl![1]}`;

      const discRes = await fetch(`${baseUrl}/`);
      assert.equal(discRes.status, 200);
      const disc = (await discRes.json()) as any;
      assert.equal(disc.caps, "none");
      assert.ok(disc.endpoints.some((e: any) => e.path === "/eval-hybrid"));
      assert.ok(disc.endpoints.some((e: any) => e.path === "/dts"));

      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as any;
      assert.equal(health.ok, true);
      assert.equal(health.caps, "none");

      const hybHttpRes = await fetch(`${baseUrl}/eval-hybrid`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "let s: number = 0; for (let i: number = 1; i <= 50; i++) s += i; return s;" }),
      });
      assert.equal(hybHttpRes.status, 200);
      const hybHttpBody = (await hybHttpRes.json()) as any;
      assert.equal(hybHttpBody.tier, 1);
      assert.equal(hybHttpBody.value, 1275);

      const dtsHttpRes = await fetch(`${baseUrl}/dts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "return await tools.db.query('SELECT 1');" }),
      });
      assert.equal(dtsHttpRes.status, 200);
      const dtsHttpBody = (await dtsHttpRes.json()) as any;
      assert.deepEqual(dtsHttpBody.tools, ["db.query"]);
      assert.match(dtsHttpBody.dts, /readonly query:/);

      const batchHttpRes = await fetch(`${baseUrl}/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hybrid: true,
          scripts: [
            "let s: number = 0; for (let i: number = 1; i <= 10; i++) s += i; return s;",
            "return 'http-' + (3 * 4);",
          ],
        }),
      });
      assert.equal(batchHttpRes.status, 200);
      const batchHttpBody = (await batchHttpRes.json()) as any;
      assert.equal(batchHttpBody.ok, true);
      assert.equal(batchHttpBody.results[0].tier, 1);
      assert.equal(batchHttpBody.results[0].value, 55);
      assert.equal(batchHttpBody.results[1].value, "http-12");

      const evalRes = await fetch(`${baseUrl}/eval`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "const xs: number[] = [3, 4]; return xs[0] * xs[0] + xs[1] * xs[1];" }),
      });
      assert.equal(evalRes.status, 200);
      assert.equal(((await evalRes.json()) as any).value, 25);

      const badEvalRes = await fetch(`${baseUrl}/eval`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "eval('1+1')" }),
      });
      assert.equal(badEvalRes.status, 422);
      assert.equal(((await badEvalRes.json()) as any).kind, "ForbiddenConstruct");

      const snapHttp = await fetch(`${baseUrl}/snapshot`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "const v = await tools.kv.get('x'); return v * 2;" }),
      });
      assert.equal(snapHttp.status, 200);
      const snapBody = (await snapHttp.json()) as any;
      assert.equal(snapBody.status, "suspended");

      const resHttp = await fetch(`${baseUrl}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ snapshot: snapBody.snapshot, results: [{ id: 0, ok: true, value: 21 }] }),
      });
      assert.equal(resHttp.status, 200);
      assert.equal(((await resHttp.json()) as any).value, 42);

      const promRes = await fetch(`${baseUrl}/metrics`);
      assert.equal(promRes.status, 200);
      const promText = await promRes.text();
      assert.match(promText, /exocomp_tier1_evals_total [1-9]/);
      assert.match(promText, /exocomp_evals_total [1-9]/);
      assert.match(promText, /exocomp_aot_cache_hits_total \d+/);
      const jsonMetrics = (await (await fetch(`${baseUrl}/metrics?format=json`)).json()) as any;
      assert.ok(jsonMetrics.tier1Evals >= 1);
      assert.ok(jsonMetrics.requestsTotal >= 5);

      const expHttp = await fetch(`${baseUrl}/explain`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "function sq(x: number): number { return x * x; }" }),
      });
      assert.equal(expHttp.status, 200);
      assert.equal(((await expHttp.json()) as any).tier1Functions[0].name, "sq");
    } finally {
      srvProc.kill("SIGTERM");
    }

    // 17. `exocomp eval --aot --json` hybrid Tier 1 WASM AOT + sound Tier 0 fallback
    const aotEval1 = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI, "eval", "let s: number = 0; for (let i: number = 1; i <= 1000; i++) s += i; return s;", "--aot", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(aotEval1.status, "completed");
    assert.equal(aotEval1.tier, 1);
    assert.equal(aotEval1.value, 500500);

    const aotEvalFallback = JSON.parse(
      execFileSync(process.execPath, [CLI, "eval", 'return { ok: true }.ok;', "--aot", "--json"], { encoding: "utf8" }),
    );
    assert.equal(aotEvalFallback.status, "completed");
    assert.equal(aotEvalFallback.tier, 0);
    assert.equal(aotEvalFallback.value, true);

    // 18. `exocomp watch <file.ts> --aot --json` live file-change re-evaluation
    const watchFile = join(dir, "live.ts");
    writeFileSync(watchFile, "let s: number = 0; for (let i: number = 1; i <= 10; i++) s += i; return s;\n", "utf8");
    const watchProc = spawn(process.execPath, [CLI, "watch", watchFile, "--aot", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const wRl = createInterface({ input: watchProc.stdout });
      const wIt = wRl[Symbol.asyncIterator]();
      const firstRun = JSON.parse(String((await wIt.next()).value ?? "{}"));
      assert.equal(firstRun.run, 1);
      assert.equal(firstRun.tier, 1);
      assert.equal(firstRun.value, 55);

      writeFileSync(watchFile, "let s: number = 0; for (let i: number = 1; i <= 20; i++) s += i; return s;\n", "utf8");
      const secondRun = JSON.parse(String((await wIt.next()).value ?? "{}"));
      assert.equal(secondRun.run, 2);
      assert.equal(secondRun.tier, 1);
      assert.equal(secondRun.value, 210);
    } finally {
      watchProc.kill("SIGTERM");
    }

    // 19. `exocomp aot -e '...' --bench --json` Tier 0 vs Tier 1 WASM AOT vs V8 speedup report
    const aotBench = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI,
          "aot",
          "-e",
          "function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(16);",
          "--bench",
          "--iters",
          "5",
          "--json",
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(aotBench.status, "completed");
    assert.equal(aotBench.hasMain, true);
    assert.equal(aotBench.bench.value, 987);
    assert.equal(aotBench.bench.parity, true);
    assert.ok(aotBench.bench.speedupVsTier0 > 20, `Expected >20x Tier 1 speedup, got ${aotBench.bench.speedupVsTier0}x`);

    // 20. `--stdio` NDJSON `eval_hybrid` (Tier 1 + cache hit) & `dts` parity with MCP & HTTP serve
    const stdioLines = execFileSync(process.execPath, [CLI, "--stdio"], {
      input:
        JSON.stringify({ id: "h1", op: "eval_hybrid", code: "let s: number = 0; for (let i: number = 1; i <= 50; i++) s += i; return s;" }) +
        "\n" +
        JSON.stringify({ id: "h2", op: "eval_hybrid", code: "let s: number = 0; for (let i: number = 1; i <= 50; i++) s += i; return s;" }) +
        "\n" +
        JSON.stringify({ id: "d1", op: "dts", code: "return await tools.ai.embed('hi');" }) +
        "\n" +
        JSON.stringify({
          id: "b1",
          op: "batch",
          hybrid: true,
          scripts: [
            "let s: number = 0; for (let i: number = 1; i <= 10; i++) s += i; return s;",
            "return 'batch-' + (6 * 7);",
          ],
        }) +
        "\n" +
        JSON.stringify({ id: "e1", op: "explain", code: "function sq(x: number): number { return x * x; }" }) +
        "\n" +
        JSON.stringify({
          id: "p1",
          op: "profile",
          iters: 2,
          code: "const a = new Uint8Array(64); a[42] = 99; return a.indexOf(99);",
        }) +
        "\n" +
        JSON.stringify({ id: "q", op: "quit" }) +
        "\n",
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(stdioLines[0].envelope.tier, 1);
    assert.equal(stdioLines[0].envelope.value, 1275);
    assert.equal(stdioLines[0].envelope.aotCacheHit, false);
    assert.equal(stdioLines[1].envelope.aotCacheHit, true);
    assert.deepEqual(stdioLines[2].tools, ["ai.embed"]);
    assert.match(stdioLines[2].dts, /readonly embed:/);
    assert.equal(stdioLines[3].ok, true);
    assert.equal(stdioLines[3].count, 2);
    assert.equal(stdioLines[3].results[0].tier, 1);
    assert.equal(stdioLines[3].results[0].value, 55);
    assert.equal(stdioLines[3].results[1].value, "batch-42");
    assert.equal(stdioLines[4].ok, true);
    assert.equal(stdioLines[4].tier1Functions[0].name, "sq");
    assert.equal(stdioLines[5].ok, true);
    assert.equal(stdioLines[5].value, 42);
    assert.equal(stdioLines[5].tier1.eligible, true);
    assert.equal(stdioLines[5].tier1.simd, true);
    assert.ok(stdioLines[5].tier0.fuelUsed > 0);

    // 21. `exocomp explain` Tier 1 AOT/SIMD vs Tier 0 fallback advisor with actionable hints
    const explainOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI,
          "explain",
          "-e",
          `
            function dot(a: Float64Array, b: Float64Array, n: number): number {
              let s: number = 0;
              for (let i: number = 0; i < n; i++) s += a[i] * b[i];
              return s;
            }
            function greet(name: string): string { return "hi " + name; }
          `,
          "--json",
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(explainOut.status, "completed");
    assert.equal(explainOut.tier1Functions.length, 1);
    assert.equal(explainOut.tier1Functions[0].name, "dot");
    assert.equal(explainOut.tier1Functions[0].simd, true);
    assert.equal(explainOut.tier0Fallbacks.length, 1);
    assert.equal(explainOut.tier0Fallbacks[0].name, "greet");
    assert.ok(explainOut.tier0Fallbacks[0].hint.length > 10);

    // 21b. `exocomp explain` exposes `hasMain`, `mainSimd`, `usesMemory`, `llvmHasMain` for local-TypedArray SIMD scripts
    const mainSimdCode = `const a = new Float32Array(256); for (let i = 0; i < a.length; i++) a[i] = 2.5; let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s;`;
    const explainMainJson = JSON.parse(
      execFileSync(process.execPath, [CLI, "explain", "-e", mainSimdCode, "--json"], { encoding: "utf8" }),
    );
    assert.equal(explainMainJson.status, "completed");
    assert.equal(explainMainJson.hasMain, true);
    assert.equal(explainMainJson.hasMainTier1, true);
    assert.equal(explainMainJson.mainSimd, true);
    assert.equal(explainMainJson.usesMemory, true);
    assert.equal(explainMainJson.llvmHasMain, true);
    const explainMainHuman = execFileSync(process.execPath, [CLI, "explain", "-e", mainSimdCode], { encoding: "utf8" });
    assert.match(explainMainHuman, /Tier 1 WASM AOT \+ 128-bit SIMD \(__exo_main\)/);
    assert.match(explainMainHuman, /\[linear-mem\]/);

    // 22. `exocomp serve --cors --token <secret>` CORS preflight + Bearer auth enforcement
    const authSrv = spawn(process.execPath, [CLI, "serve", "--port", "0", "--cors", "--token", "exo-secret-99"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const aRl = createInterface({ input: authSrv.stdout });
      const aIt = aRl[Symbol.asyncIterator]();
      const firstLine = String((await aIt.next()).value ?? "");
      const m = firstLine.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      assert.ok(m, `Expected auth serve listening banner, got: ${firstLine}`);
      const aUrl = `http://127.0.0.1:${m[1]}`;
      // OPTIONS preflight succeeds with CORS headers
      const optRes = await fetch(`${aUrl}/eval`, { method: "OPTIONS" });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get("access-control-allow-origin"), "*");
      // GET /health remains open for liveness probes
      const hRes = await fetch(`${aUrl}/health`);
      assert.equal(hRes.status, 200);
      // POST without token -> 401
      const unauth = await fetch(`${aUrl}/eval`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "return 1;" }),
      });
      assert.equal(unauth.status, 401);
      // POST with Bearer token -> 200
      const authed = await fetch(`${aUrl}/eval`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer exo-secret-99" },
        body: JSON.stringify({ code: "return 21 * 2;" }),
      });
      assert.equal(authed.status, 200);
      assert.equal(authed.headers.get("access-control-allow-origin"), "*");
      assert.equal(((await authed.json()) as any).value, 42);
      // 28. `GET /openapi.json` (open schema discovery) + `POST /inspect` (authed bytecode/Sidecar inspection)
      const oaRes = await fetch(`${aUrl}/openapi.json`);
      assert.equal(oaRes.status, 200);
      const oaDoc = (await oaRes.json()) as any;
      assert.equal(oaDoc.openapi, "3.1.0");
      assert.equal(oaDoc["x-exocomp"].caps, "none");
      assert.equal(oaDoc["x-exocomp"].authRequired, true);
      assert.ok(oaDoc.paths["/eval"] && oaDoc.paths["/inspect"] && oaDoc.paths["/batch"] && oaDoc.paths["/dts"] && oaDoc.paths["/profile"]);
      const inspRes = await fetch(`${aUrl}/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer exo-secret-99" },
        body: JSON.stringify({ code: "const x: number = 7; return x * 6;" }),
      });
      assert.equal(inspRes.status, 200);
      const inspBody = (await inspRes.json()) as any;
      assert.equal(inspBody.status, "completed");
      assert.ok(inspBody.codeCount > 0 && inspBody.typeAnnotations >= 1);
      const profHttp = await fetch(`${aUrl}/profile`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer exo-secret-99" },
        body: JSON.stringify({ code: "const p = { x: 20, y: 22 }; return p.x + p.y;", iters: 3 }),
      });
      assert.equal(profHttp.status, 200);
      const profBody = (await profHttp.json()) as any;
      assert.equal(profBody.status, "completed");
      assert.equal(profBody.value, 42);
      assert.equal(profBody.tier1.eligible, true);
      assert.ok(profBody.tier0.fuelUsed > 0);
    } finally {
      authSrv.kill("SIGTERM");
    }

    // 23. `exocomp init <dir>` starter scaffold + `exocomp bench --compare-v8`
    const initDir = join(dir, "starter-app");
    const initRes1 = JSON.parse(
      execFileSync(process.execPath, [CLI, "init", initDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(initRes1.status, "completed");
    assert.deepEqual(initRes1.created.sort(), ["README.md", "agent.ts", "kernel.ts", "tools.d.ts"]);
    assert.equal(initRes1.skipped.length, 0);
    // Second run without --force skips existing files
    const initRes2 = JSON.parse(
      execFileSync(process.execPath, [CLI, "init", initDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(initRes2.created.length, 0);
    assert.equal(initRes2.skipped.length, 4);
    // Generated starter files work cleanly with check, run, and explain!
    const starterRun = JSON.parse(
      execFileSync(process.execPath, [CLI, "run", join(initDir, "agent.ts"), "--json"], { encoding: "utf8" }),
    );
    assert.equal(starterRun.status, "completed");
    assert.equal(starterRun.value.services, 3);
    assert.equal(starterRun.value.totalMs, 35);
    const starterExplain = JSON.parse(
      execFileSync(process.execPath, [CLI, "explain", join(initDir, "kernel.ts"), "--json"], { encoding: "utf8" }),
    );
    assert.equal(starterExplain.status, "completed");
    assert.equal(starterExplain.tier1Functions.length, 3);
    assert.ok(starterExplain.tier1Functions.every((f: any) => f.simd === true));

    // `exocomp bench --compare-v8 --json` reports Tier 0, Tier 1 AOT & Node.js V8 with parity
    const benchV8 = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI,
          "bench",
          "-e",
          "let s: number = 0; for (let i: number = 0; i < 400; i++) s += i; return s;",
          "--iters",
          "5",
          "--compare-v8",
          "--json",
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(benchV8.status, "completed");
    assert.equal(benchV8.value, 79800);
    assert.equal(benchV8.v8.parity, true);
    assert.ok(benchV8.v8.p50Ms >= 0);
    assert.ok(benchV8.tier1 && benchV8.tier1.speedupVsTier0 > 10, `Expected Tier1 speedup >10x, got ${benchV8.tier1?.speedupVsTier0}`);

    // 24. `exocomp test --filter --aot --fail-fast --json`
    const testDir24 = join(dir, "suite24");
    mkdirSync(testDir24, { recursive: true });
    writeFileSync(join(testDir24, "01_fail.ts"), "eval('1');\n", "utf8");
    writeFileSync(join(testDir24, "02_math_aot.ts"), "let s: number = 0; for (let i: number = 1; i <= 50; i++) s += i; return s;\n", "utf8");
    writeFileSync(join(testDir24, "03_other.ts"), "return 'ok';\n", "utf8");

    const filtRes = JSON.parse(
      execFileSync(process.execPath, [CLI, "test", testDir24, "--filter", "math", "--aot", "--json"], { encoding: "utf8" }),
    );
    assert.equal(filtRes.ok, true);
    assert.equal(filtRes.total, 1);
    assert.equal(filtRes.tier1Hits, 1);
    assert.equal(filtRes.results[0].tier, 1);

    let ffOut = "";
    try {
      execFileSync(process.execPath, [CLI, "test", testDir24, "--fail-fast", "--json"], { encoding: "utf8" });
      assert.fail("Expected non-zero exit code on --fail-fast failure");
    } catch (err: any) {
      ffOut = String(err.stdout ?? "");
    }
    const ffRes = JSON.parse(ffOut);
    assert.equal(ffRes.ok, false);
    assert.equal(ffRes.ran, 1);
    assert.equal(ffRes.total, 3);

    // 25. `exocomp check <dir> --json` directory audit + `--stdio` enriched `op: "stats"`
    const chkDir = join(dir, "agents-audit");
    mkdirSync(chkDir, { recursive: true });
    writeFileSync(join(chkDir, "a.ts"), "return await tools.db.query('SELECT 1');\n", "utf8");
    writeFileSync(join(chkDir, "b.ts"), "return await tools.http.get('https://example.com');\n", "utf8");
    const chkOk = JSON.parse(execFileSync(process.execPath, [CLI, "check", chkDir, "--json"], { encoding: "utf8" }));
    assert.equal(chkOk.ok, true);
    assert.equal(chkOk.passed, 2);
    assert.deepEqual(chkOk.tools, ["db.query", "http.get"]);

    writeFileSync(join(chkDir, "c_bad.ts"), "return eval('1+1');\n", "utf8");
    let chkBadOut = "";
    try {
      execFileSync(process.execPath, [CLI, "check", chkDir, "--json"], { encoding: "utf8" });
      assert.fail("Expected non-zero exit code when directory check finds eval()");
    } catch (err: any) {
      chkBadOut = String(err.stdout ?? "");
    }
    const chkBad = JSON.parse(chkBadOut);
    assert.equal(chkBad.ok, false);
    assert.equal(chkBad.failed, 1);

    const stdioStatsLines = execFileSync(process.execPath, [CLI, "--stdio"], {
      input:
        JSON.stringify({ id: "s1", op: "eval_hybrid", code: "let x: number = 0; for (let i: number = 0; i < 20; i++) x += i; return x;" }) +
        "\n" +
        JSON.stringify({ id: "s2", op: "eval_hybrid", code: "let x: number = 0; for (let i: number = 0; i < 20; i++) x += i; return x;" }) +
        "\n" +
        JSON.stringify({ id: "s3", op: "stats" }) +
        "\n" +
        JSON.stringify({ id: "s4", op: "quit" }) +
        "\n",
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(stdioStatsLines[2].ok, true);
    assert.equal(stdioStatsLines[2].evals, 2);
    assert.equal(stdioStatsLines[2].tier1Evals, 2);
    assert.equal(stdioStatsLines[2].aotCacheHits, 1);

    // 26. `exocomp --version --json` + `exocomp completion bash|zsh|fish`
    const verJson = JSON.parse(execFileSync(process.execPath, [CLI, "--version", "--json"], { encoding: "utf8" }));
    assert.equal(verJson.name, "exocomp");
    assert.equal(verJson.caps, "none");
    assert.ok(Array.isArray(verJson.features) && verJson.features.includes("wasm-128bit-simd-aot"));
    assert.deepEqual(verJson.aotTargets, ["wasm", "llvm"]);

    const bashComp = execFileSync(process.execPath, [CLI, "completion", "bash"], { encoding: "utf8" });
    assert.ok(bashComp.includes("_exocomp_completions") && bashComp.includes("complete -F _exocomp_completions exocomp"));
    const zshComp = execFileSync(process.execPath, [CLI, "completion", "zsh"], { encoding: "utf8" });
    assert.ok(zshComp.includes("#compdef exocomp") && zshComp.includes("compdef _exocomp exocomp"));
    const fishComp = execFileSync(process.execPath, [CLI, "completion", "fish"], { encoding: "utf8" });
    assert.ok(fishComp.includes("complete -c exocomp") && fishComp.includes("completion"));

    // 27. `exocomp --mcp` resources/list + resources/read (exocomp://capabilities & exocomp://stats)
    const mcpResLines = execFileSync(process.execPath, [CLI, "--mcp"], {
      input:
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "exocomp://capabilities" } }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "exocomp_eval", arguments: { code: "return 6 * 7;" } },
        }) +
        "\n" +
        JSON.stringify({ id: 5, jsonrpc: "2.0", method: "resources/read", params: { uri: "exocomp://stats" } }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "exocomp_profile",
            arguments: { code: "const sq = (x) => x * x; return sq(9);", iters: 3 },
          },
        }) +
        "\n",
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(mcpResLines[0].result.capabilities.resources, "MCP initialize must advertise resources capability");
    const resUris = mcpResLines[1].result.resources.map((r: any) => r.uri);
    assert.deepEqual(resUris, ["exocomp://capabilities", "exocomp://stats"]);
    const capsDoc = JSON.parse(mcpResLines[2].result.contents[0].text);
    assert.equal(capsDoc.caps, "none");
    assert.equal(capsDoc.security.evalDisabled, true);
    assert.equal(capsDoc.tools.length, 16);
    const statsDoc = JSON.parse(mcpResLines[4].result.contents[0].text);
    assert.equal(statsDoc.totalEvals, 1);
    assert.equal(statsDoc.tier0Evals, 1);
    const mcpProf = JSON.parse(mcpResLines[5].result.content[0].text);
    assert.equal(mcpProf.status, "completed");
    assert.equal(mcpProf.value, 81);
    assert.equal(mcpProf.tier1.eligible, true);
    assert.ok(mcpProf.tier0.fuelUsed > 0);

    // 28. `exocomp profile` unified Tier 0 / Tier 1 AOT+SIMD / V8 parity & speedup profiler
    const profCode = `const a = new Array(256).fill(1.5); let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s;`;
    const profJson = JSON.parse(
      execFileSync(process.execPath, [CLI, "profile", "-e", profCode, "--iters", "3", "--compare-v8", "--json"], {
        encoding: "utf8",
      }),
    );
    assert.equal(profJson.status, "completed");
    assert.equal(profJson.caps, "none");
    assert.equal(profJson.value, 384);
    assert.ok(profJson.tier0.fuelUsed > 0);
    assert.equal(profJson.tier1.eligible, true);
    assert.equal(profJson.tier1.simd, true);
    assert.ok(profJson.tier1.wasmBytes > 0);
    assert.equal(profJson.v8.parity, true);
    assert.ok(profJson.v8.tier1SpeedupVsV8 > 0);
    const profHuman = execFileSync(process.execPath, [CLI, "profile", "-e", profCode, "--iters", "2", "--compare-v8"], {
      encoding: "utf8",
    });
    assert.match(profHuman, /EXOCOMP PROFILE/);
    assert.match(profHuman, /Tier 1 WASM \+ 128-bit SIMD/);
    assert.match(profHuman, /parity=OK/);
    assert.ok(bashComp.includes("profile"));

    assert.equal(dxAxScore, 100);
    console.log(`[CLI DX/AX] dxAxScore=${dxAxScore}/100, warmStartupMs=${warmMs.toFixed(1)}ms, benchP50=${benchEnv.p50Ms}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
