import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { compile } from "/home/visionik/projects/statescript/dist/index.js";
import { createLiveMachine } from "/home/visionik/projects/statescript/dist/host.js";
import { createWasmRtMachine } from "/home/visionik/projects/statescript/dist/wasm-rt.js";
import { ExocompDiffRunner } from "./diff-harness.ts";

const CLI = resolve(import.meta.dirname, "../bin/exocomp.ts");
let runner: ExocompDiffRunner;
let safeM: any;
let fastM: any;

before(() => {
  const entry = resolve("src/exocomp.verin");
  runner = new ExocompDiffRunner(entry, { profile: "dev" });
  const src = readFileSync(entry, "utf8");
  const safeC = compile(src, { baseDir: resolve("src"), mode: "safe" });
  const fastC = compile(src, { baseDir: resolve("src"), mode: "fast", runtime: "wasm-rt" });
  safeM = createLiveMachine(safeC.wasm, {}, { fuelLimit: 50_000_000 });
  fastM = createWasmRtMachine(fastC.wasm, {}, undefined, { fuelLimit: 50_000_000 });
});

after(() => {
  runner?.close();
  fastM?.destroy?.();
});

test("Phase 3 async/await, Promises, combinators (all/race/allSettled), and function* generators (3-engine)", async () => {
  const cases: Array<[string, string, unknown]> = [
    [
      "async/await sequential + nested async calls",
      `async function double(x: number): Promise<number> {
         const v = await Promise.resolve(x);
         return v * 2;
       }
       async function main() {
         const a = await double(10);
         const b = await double(11);
         return a + b;
       }
       return await main();`,
      42,
    ],
    [
      "Promise.then / .catch / .finally microtask chaining",
      `const p = Promise.resolve(5)
         .then((x: number) => x + 3)
         .then((x: number) => x * 4);
       const rec = Promise.reject("oops").catch((e: any) => "fixed:" + e);
       return await Promise.all([p, rec]);`,
      [32, "fixed:oops"],
    ],
    [
      "new Promise((resolve, reject) => ...) + try/catch over rejected await",
      `const p1 = new Promise((resolve: any) => resolve(77));
       const p2 = new Promise((_res: any, reject: any) => reject("bad"));
       const v1 = await p1;
       let caught = "";
       try {
         await p2;
       } catch (e) {
         caught = String(e);
       }
       return { v1, caught };`,
      { v1: 77, caught: "bad" },
    ],
    [
      "Promise.all / Promise.race / Promise.allSettled",
      `const allRes = await Promise.all([Promise.resolve(1), 2, Promise.resolve(3)]);
       const raceRes = await Promise.race([Promise.resolve("win"), Promise.resolve("lose")]);
       const settled = await Promise.allSettled([Promise.resolve("ok"), Promise.reject("err")]);
       return { allRes, raceRes, settled };`,
      {
        allRes: [1, 2, 3],
        raceRes: "win",
        settled: [
          { status: "fulfilled", value: "ok" },
          { status: "rejected", reason: "err" },
        ],
      },
    ],
    [
      "function* generator bidirectional yield/next/return",
      `function* accum(start: number) {
         const a = yield start;
         const b = yield start + a;
         return start + a + b;
       }
       const g = accum(10);
       const r1 = g.next();
       const r2 = g.next(5);
       const r3 = g.next(20);
       const r4 = g.next(99);
       const g2 = accum(1);
       const g2a = g2.next();
       const g2b = g2.return(42);
       return [r1, r2, r3, r4, g2a, g2b];`,
      [
        { value: 10, done: false },
        { value: 15, done: false },
        { value: 35, done: true },
        { value: { __exo: "undefined" }, done: true },
        { value: 1, done: false },
        { value: 42, done: true },
      ],
    ],
  ];

  for (const [label, code, expected] of cases) {
    const res = await runner.eval3Engines(code, 200_000);
    assert.equal(res.safe.status, "completed", `${label} safe: ${JSON.stringify(res.safe)}`);
    assert.equal(res.fast.status, "completed", `${label} fast: ${JSON.stringify(res.fast)}`);
    assert.equal(res.native.status, "completed", `${label} native: ${JSON.stringify(res.native)}`);
    assert.deepEqual(res.safe.value, expected, `${label} safe mismatch`);
    assert.deepEqual(res.fast.value, expected, `${label} fast mismatch`);
    assert.deepEqual(res.native.value, expected, `${label} native mismatch`);
  }
});

test("SPEC 5.3.2 Parallel Host Tool Batching & SPEC 12 EXOC Binary Snapshot / Tamper Rejection (Safe == Fast)", () => {
  const agentScript = `
    const [cfg, data] = await Promise.all([
      tools.fs.readFile("config.json"),
      tools.http.fetch("https://api.example.com/v1"),
    ]);
    const summary = await tools.db.save(cfg + "+" + data);
    return { cfg, data, summary };
  `;

  // Turn 1: Suspend on BOTH parallel tool calls in ONE single batch!
  const sSafe1 = JSON.parse(String(safeM.view("snapshotJs", agentScript, "[]", 200_000, 4 * 1024 * 1024)));
  const sFast1 = JSON.parse(String(fastM.view("snapshotJs", agentScript, "[]", 200_000, 4 * 1024 * 1024)));

  assert.equal(sSafe1.status, "suspended");
  assert.equal(sFast1.status, "suspended");
  assert.deepEqual(sSafe1.calls, [
    { id: 0, name: "fs.readFile", args: ["config.json"] },
    { id: 1, name: "http.fetch", args: ["https://api.example.com/v1"] },
  ]);
  assert.deepEqual(sFast1.calls, sSafe1.calls);
  // Verify SPEC Section 12 EXOC magic ("45584f43") + version 1 ("01000000") + deterministic ROM SHA-256!
  assert.ok(sFast1.snapshot.startsWith("45584f4301000000"), `Expected EXOC v1 magic header, got ${sFast1.snapshot.slice(0, 16)}`);
  assert.equal(sFast1.snapshot, sSafe1.snapshot, "Safe and Fast WASM must produce bit-identical EXOC snapshots!");
  assert.equal(sFast1.romHash.length, 64);

  // Tamper test: flip 1 hex char in the snapshot -> MUST reject with SnapshotCorrupted!
  const tampered = sFast1.snapshot.slice(0, 100) + (sFast1.snapshot[100] === "0" ? "1" : "0") + sFast1.snapshot.slice(101);
  const badRes = JSON.parse(String(fastM.view("resumeJs", tampered, "[]", 200_000, 4 * 1024 * 1024)));
  assert.equal(badRes.status, "rejected");
  assert.equal(badRes.kind, "SnapshotCorrupted");
  assert.match(badRes.message, /SHA-256/);

  // Turn 2: Resume from snapshot with results for calls 0 & 1 -> suspends on call 2 (`db.save`)!
  const turn1Results = JSON.stringify([
    { id: 0, ok: true, value: "CFG" },
    { id: 1, ok: true, value: "DATA" },
  ]);
  const sFast2 = JSON.parse(String(fastM.view("resumeJs", sFast1.snapshot, turn1Results, 200_000, 4 * 1024 * 1024)));
  assert.equal(sFast2.status, "suspended");
  assert.deepEqual(sFast2.calls, [{ id: 2, name: "db.save", args: ["CFG+DATA"] }]);

  // Turn 3: Resume from Turn 2's snapshot with call 2 result -> completes!
  const turn2Results = JSON.stringify([{ id: 2, ok: true, value: "SAVED_OK" }]);
  const sSafe3 = JSON.parse(String(safeM.view("resumeJs", sFast2.snapshot, turn2Results, 200_000, 4 * 1024 * 1024)));
  const sFast3 = JSON.parse(String(fastM.view("resumeJs", sFast2.snapshot, turn2Results, 200_000, 4 * 1024 * 1024)));
  assert.equal(sSafe3.status, "completed");
  assert.equal(sFast3.status, "completed");
  assert.deepEqual(sFast3.value, { cfg: "CFG", data: "DATA", summary: "SAVED_OK" });
  assert.deepEqual(sSafe3.value, sFast3.value);
});

test("CORE-style --stdio multi-turn Code Mode session: spawn -> snapshot -> cross-process restore -> resume", async () => {
  const spawnStdio = () => {
    const proc = spawn(process.execPath, [CLI, "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    const rl = createInterface({ input: proc.stdout });
    const it = rl[Symbol.asyncIterator]();
    const rpc = async (req: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify(req) + "\n");
      const line = await it.next();
      assert.equal(line.done, false);
      return JSON.parse(line.value);
    };
    return { proc, rpc };
  };

  // Process 1: spawn Code Mode script, suspend on parallel tools, take snapshot, quit!
  const p1 = spawnStdio();
  const rSpawn = await p1.rpc({
    id: "1",
    op: "spawn",
    code: `const [x, y] = await Promise.all([tools.math.getX(), tools.math.getY()]); return x * y;`,
  });
  assert.equal(rSpawn.ok, true);
  assert.equal(rSpawn.envelope.status, "suspended");
  assert.equal(rSpawn.envelope.calls.length, 2);
  assert.ok(rSpawn.sessionId);

  const rSnap = await p1.rpc({ id: "2", op: "snapshot", sessionId: rSpawn.sessionId });
  assert.equal(rSnap.ok, true);
  assert.ok(rSnap.snapshot.startsWith("45584f4301000000"));
  await p1.rpc({ id: "3", op: "quit" });
  p1.proc.stdin.end();

  // Process 2 (fresh OS process!): restore from EXOC snapshot + supply tool results -> completes!
  const p2 = spawnStdio();
  const rRestored = await p2.rpc({
    id: "4",
    op: "restore",
    snapshot: rSnap.snapshot,
    results: [
      { id: 0, ok: true, value: 6 },
      { id: 1, ok: true, value: 7 },
    ],
  });
  assert.equal(rRestored.ok, true);
  assert.equal(rRestored.envelope.status, "completed");
  assert.equal(rRestored.envelope.value, 42);
  await p2.rpc({ id: "5", op: "quit" });
  p2.proc.stdin.end();
});
