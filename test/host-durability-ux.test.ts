/**
 * Phase 3 Verification: Host Durability ABI, Lazy Namespaces, Observe Hooks,
 * Stateful Code Mode SDK (`createExocompSession`), Interactive REPL & Protocols (`--stdio`, `--mcp`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  Host,
  createExocompSession,
  restoreExocompSession,
  type HostToolMap,
} from "../src/sdk.ts";

const CLI = resolve("bin/exocomp.ts");

test("Phase 3.1: Host.fn, Host.durableFn suspend/restore/resume, Host.namespace fuzzy suggestions, Host.observe & Host.fail", async () => {
  let startCount = 0;
  let waitCount = 0;
  const trace: string[] = [];

  // 120-tool lazy catalog simulating a large MCP server
  const catalogNames = Array.from({ length: 120 }, (_, i) => `tool_${i}`).concat(["status", "diff", "commit"]);
  const tools: HostToolMap = {
    math: {
      double: Host.observe(
        Host.fn(([n]) => Number(n) * 2, { type: "sync", idempotent: true }),
        {
          before: (c) => { trace.push(`before:${c.path.join(".")}`); },
          after: (c, o) => { trace.push(`after:${c.path.join(".")}:${o.status}`); },
        },
      ),
    },
    jobs: {
      render: Host.observe(
        Host.durableFn<{ jobId: string; input: number }>({
          start: ([n]) => {
            startCount += 1;
            return { jobId: `job-${startCount}`, input: Number(n) };
          },
          wait: async (tok) => {
            waitCount += 1;
            return { jobId: tok.jobId, result: tok.input * 100 };
          },
        }),
        {
          before: (c) => { trace.push(`before:${c.path.join(".")}`); },
          after: (c, o) => { trace.push(`after:${c.path.join(".")}:${o.status}`); },
        },
      ),
    },
    git: Host.namespace({
      keys: (p) => (p.length === 0 ? catalogNames : []),
      resolve: (p) => {
        if (p.join(".") === "status") {
          return Host.fn(() => ({ branch: "main", clean: true }), { type: "async", idempotent: true });
        }
        if (p.join(".") === "read") {
          return Host.fn(([f]) => {
            if (f !== "README.md") throw Host.fail("NotFound", `No file ${String(f)}`, ["README.md"]);
            return "# Exocomp";
          });
        }
        return undefined;
      },
    }),
  };

  const sess = await createExocompSession({
    tools,
    limits: { fuel: 1_000_000, maxOutputBytes: 4096, maxValueDepth: 16 },
    metadata: { user: "agent-1" },
    roundtripVerify: true,
  });

  try {
    // 1. Observed sync Host.fn + lazy Host.namespace
    const r1 = await sess.eval(`
      const d = await tools.math.double(21);
      const st = await tools.git.status();
      return { d, branch: st.branch };
    `);
    assert.equal(r1.status, "completed");
    assert.deepEqual(r1.value, { d: 42, branch: "main" });
    assert.deepEqual(trace, ["before:math.double", "after:math.double:success"]);

    // 2. Fuzzy Levenshtein "Did you mean?" suggestion on typoed tool name in 120-tool namespace!
    const rTypo = await sess.eval(`
      try {
        await tools.git.stauts();
        return "unexpected";
      } catch (e) {
        return String(e);
      }
    `);
    assert.equal(rTypo.status, "completed");
    assert.ok(String(rTypo.value).includes("git.status"), `Expected 'git.status' suggestion, got: ${rTypo.value}`);

    // 3. Structured Host.fail error with suggestions
    const rFail = await sess.eval(`
      try {
        await tools.git.read("missing.txt");
        return "unexpected";
      } catch (e) {
        return String(e);
      }
    `);
    assert.equal(rFail.status, "completed");
    assert.ok(String(rFail.value).includes("[NotFound]") && String(rFail.value).includes("README.md"));

    // 4. Durable job: start() -> suspend mid-flight -> save bytes -> restore in FRESH session -> resumeDurable()!
    trace.length = 0;
    const susp = await sess.eval(
      `const out = await tools.jobs.render(7); const tag = "done:" + out.jobId; return { tag, result: out.result };`,
      { suspendOnDurable: true },
    );
    assert.equal(susp.status, "suspended");
    assert.equal(startCount, 1);
    assert.equal(waitCount, 0);
    // `after` MUST NOT fire on suspend!
    assert.deepEqual(trace, ["before:jobs.render"]);

    const savedBundle = sess.save().bytes;
    assert.equal(new TextDecoder().decode(savedBundle.subarray(0, 4)), "EXOD");

    // Restore into a completely separate session instance (simulating another server/process!)
    const restored = await restoreExocompSession(savedBundle, { tools });
    try {
      const resumed = await restored.resumeDurable();
      assert.equal(resumed.status, "completed");
      assert.deepEqual(resumed.value, { tag: "done:job-1", result: 700 });
      // Crucial durability invariant: start() NEVER ran twice!
      assert.equal(startCount, 1);
      assert.equal(waitCount, 1);
      assert.ok(trace.includes("after:jobs.render:success"));
      // Variable `tag` from the resumed turn is NOW persisted in the restored session!
      const checkVar = await restored.eval(`tag`);
      assert.equal(checkVar.value, "done:job-1");
    } finally {
      restored.close();
    }

    // 5. Time-travel rollback + O(1) fork
    await sess.eval(`let counter = 1;`);
    await sess.eval(`counter = 2;`);
    await sess.eval(`counter = 3;`);
    assert.equal((await sess.eval(`counter`)).value, 3);
    assert.equal(sess.rollback(), true); // back past `counter` read
    assert.equal(sess.rollback(), true); // back past `counter = 3`
    assert.equal((await sess.eval(`counter`)).value, 2);

    // 6. Output cap truncation & AbortSignal cancellation
    const big = await sess.eval(`"x".repeat(10000)`);
    assert.equal(big.status, "completed");
    assert.equal(big.truncated, true);
    assert.ok(String(big.value).length <= 4096);

    const ac = new AbortController();
    ac.abort("user-cancelled");
    const ab = await sess.eval(`1 + 1`, { signal: ac.signal });
    assert.equal(ab.status, "aborted");
  } finally {
    sess.close();
  }
});

test("Phase 3.2: Interactive Stateful REPL (.fork, .switch, .save, .load, .vars, .rollback) & --stdio / --mcp sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-repl-"));
  const snapFile = join(dir, "turn.exoc");
  try {
    // 1. Stateful REPL script piped over stdin
    const replScript = [
      "let x = 10;",
      "x + 5",
      ".fork exp",
      "x = 99;",
      "x",
      `.save ${snapFile}`,
      ".switch main",
      "x",
      ".vars",
      `.load ${snapFile}`,
      "x",
      ".exit",
    ].join("\n") + "\n";

    const replOut = execFileSync(process.execPath, ["--experimental-strip-types", CLI, "repl"], {
      input: replScript,
      encoding: "utf8",
    });
    assert.ok(replOut.includes("15"), `Expected 15 in REPL output:\n${replOut}`);
    assert.ok(replOut.includes("[forked 'exp'"), `Expected fork confirmation:\n${replOut}`);
    assert.ok(replOut.includes("99"), `Expected 99 in forked branch:\n${replOut}`);
    assert.ok(replOut.includes("[switched to branch 'main']"), `Expected branch switch:\n${replOut}`);
    assert.ok(replOut.includes("10"), `Expected original x=10 on main:\n${replOut}`);
    assert.ok(replOut.includes("[loaded EXOC v2 snapshot:"), `Expected .load confirmation:\n${replOut}`);

    // 2. --stdio stateful session protocol
    const stdioIn = [
      JSON.stringify({ id: 1, op: "session_create" }),
      JSON.stringify({ id: 2, op: "session_eval", sessionId: "rs1", code: "let n = 40; return { bump(k){ n += k; return n; } };" }),
      JSON.stringify({ id: 3, op: "session_call", sessionId: "rs1", fnName: "bump", args: [2] }),
      JSON.stringify({ id: 4, op: "session_fork", sessionId: "rs1" }),
      JSON.stringify({ id: 5, op: "session_call", sessionId: "rs2", fnName: "bump", args: [10] }),
      JSON.stringify({ id: 6, op: "session_eval", sessionId: "rs1", code: "n" }),
      JSON.stringify({ id: 7, op: "quit" }),
    ].join("\n") + "\n";

    const stdioOut = execFileSync(process.execPath, ["--experimental-strip-types", CLI, "--stdio"], {
      input: stdioIn,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    assert.equal(stdioOut[0].sessionId, "rs1");
    assert.equal(stdioOut[2].envelope.value, 42);
    assert.equal(stdioOut[3].sessionId, "rs2");
    assert.equal(stdioOut[4].envelope.value, 52);
    assert.equal(stdioOut[5].envelope.value, 42);

    // 3. --mcp stateful REPL tools
    const mcpIn = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "exocomp_session_create", arguments: {} } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "exocomp_session_eval", arguments: { sessionId: "ms1", code: "const a = 7; a * 6" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "exocomp_session_fork", arguments: { sessionId: "ms1" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "exocomp_session_eval", arguments: { sessionId: "ms2", code: "a + 100" } } }),
    ].join("\n") + "\n";

    const mcpOut = execFileSync(process.execPath, ["--experimental-strip-types", CLI, "--mcp"], {
      input: mcpIn,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const rCreate = JSON.parse(mcpOut[0].result.content[0].text);
    const rEval1 = JSON.parse(mcpOut[1].result.content[0].text);
    const rFork = JSON.parse(mcpOut[2].result.content[0].text);
    const rEval2 = JSON.parse(mcpOut[3].result.content[0].text);
    assert.equal(rCreate.sessionId, "ms1");
    assert.equal(rEval1.value, 42);
    assert.equal(rFork.sessionId, "ms2");
    assert.equal(rEval2.value, 107);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
