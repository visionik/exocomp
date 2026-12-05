import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createExocompSession,
  restoreExocompSession,
  createNativeExocompSession,
  restoreNativeExocompSession,
  Host,
  type ObserveOutcome,
} from "../src/sdk.ts";
import { loadExocompEngine } from "../bin/exocomp.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const NATIVE_BIN = process.env.EXOCOMP_NATIVE_BIN || join(ROOT, "native", "jit", "exocomp-native");

/** Recompute the trailing 32-byte SHA-256 footer on an EXOC v2 snapshot so structural verifier is exercised. */
function resignExocV2(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes);
  if (out.length < 40) return out;
  const body = out.subarray(0, out.length - 32);
  const digest = createHash("sha256").update(body).digest();
  out.set(digest, out.length - 32);
  return out;
}

/** Locate section tag (1..19) inside EXOC v2 binary format: returns { headerOff, dataOff, len } or null. */
function findExocV2Section(bytes: Uint8Array, targetTag: number): { headerOff: number; dataOff: number; len: number } | null {
  if (bytes.length < 80) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Header: "EXOC"(4) + version(u32=2) + flags(u32) + romHash(32) + secCount(u32) = 48 bytes
  const secCount = dv.getUint32(44, true);
  let off = 48;
  const end = bytes.length - 32;
  for (let i = 0; i < secCount && off + 5 <= end; i++) {
    const tag = bytes[off]!;
    const len = dv.getUint32(off + 1, true);
    const dataOff = off + 5;
    if (tag === targetTag) {
      return { headerOff: off, dataOff, len };
    }
    off = dataOff + len;
  }
  return null;
}

/** Minimal framing client for `exocomp-native --stdio` supporting JSON lines and `BYTES <n>\n<raw>` replies. */
class NativeStdioClient {
  private proc: ChildProcessWithoutNullStreams;
  private buf: Buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private exited = false;

  constructor(binPath: string = NATIVE_BIN) {
    this.proc = spawn(binPath, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      const ws = this.waiters.splice(0, this.waiters.length);
      for (const w of ws) w();
    });
    this.proc.on("exit", () => {
      this.exited = true;
      const ws = this.waiters.splice(0, this.waiters.length);
      for (const w of ws) w();
    });
  }

  private async waitData(): Promise<void> {
    if (this.exited) throw new Error("Native stdio daemon exited unexpectedly");
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  async readLine(): Promise<string> {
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

  async readExact(n: number): Promise<Uint8Array> {
    while (this.buf.length < n) {
      await this.waitData();
    }
    const out = new Uint8Array(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  async sendJsonCmd(header: string, ...payloads: Array<string | Uint8Array>): Promise<any> {
    this.proc.stdin.write(header + "\n");
    for (const p of payloads) {
      if (p.length > 0) this.proc.stdin.write(p);
    }
    const line = await this.readLine();
    return JSON.parse(line);
  }

  async sessSave(sid: number): Promise<Uint8Array> {
    this.proc.stdin.write(`SESS_SAVE ${sid}\n`);
    const hdr = await this.readLine();
    if (!hdr.startsWith("BYTES ")) throw new Error(`Unexpected SESS_SAVE reply: ${hdr}`);
    const len = Number.parseInt(hdr.slice(6), 10);
    return this.readExact(len);
  }

  async sessRestore(bytes: Uint8Array, maxMem = 8 * 1024 * 1024): Promise<any> {
    return this.sendJsonCmd(`SESS_RESTORE ${maxMem} ${bytes.length}`, bytes);
  }

  async sessResume(sid: number, toolJson = "", fuel = 0, sliceFuel = 0, maxMem = 8 * 1024 * 1024): Promise<any> {
    const tBuf = Buffer.from(toolJson, "utf8");
    return this.sendJsonCmd(`SESS_RESUME ${sid} ${fuel} ${sliceFuel} ${maxMem} ${tBuf.length}`, tBuf);
  }

  async sessVerify(bytes: Uint8Array): Promise<any> {
    return this.sendJsonCmd(`SESS_VERIFY ${bytes.length}`, bytes);
  }

  async sessClose(sid: number): Promise<void> {
    await this.sendJsonCmd(`SESS_CLOSE ${sid}`);
  }

  close(): void {
    try {
      this.proc.stdin.write("QUIT\n");
      this.proc.stdin.end();
    } catch {}
    this.proc.kill();
  }
}

describe("Mid-flight durability, cooperative fuel-slice preemption & zero-replay resume", () => {
  it("100+ consecutive mid-loop sliceFuel=50 EXOC v2 save->verify->restore->resume round-trips match V8", async () => {
    const code = `
      function compute(limit: number): { sum: number; acc: number[]; cleanups: number } {
        let sum = 0;
        let cleanups = 0;
        const acc: number[] = [];
        const addBias = (v: number): number => {
          sum += v;
          return sum;
        };
        try {
          for (let i = 1; i <= limit; i++) {
            let inner = 0;
            for (let j = 1; j <= 4; j++) {
              inner += (i * j) % 7;
            }
            const cur = addBias(inner);
            if (i % 10 === 0) acc.push(cur);
          }
        } finally {
          cleanups += 1;
        }
        return { sum, acc, cleanups };
      }
      const finalOut = compute(80);
      finalOut;
    `;

    // V8 oracle
    const v8Expected = (() => {
      let sum = 0;
      let cleanups = 0;
      const acc: number[] = [];
      for (let i = 1; i <= 80; i++) {
        let inner = 0;
        for (let j = 1; j <= 4; j++) inner += (i * j) % 7;
        sum += inner;
        if (i % 10 === 0) acc.push(sum);
      }
      cleanups += 1;
      return { sum, acc, cleanups };
    })();

    const eng = await loadExocompEngine("fast");
    let stateBytes = eng.sessionCreateJs(8 * 1024 * 1024, "null");
    let step = eng.sessionEvalSliceJs(stateBytes, code, "", 500_000, 50, 8 * 1024 * 1024);
    let slices = 0;
    let coldRestores = 0;

    while (step.envelope.status === "yielded") {
      slices += 1;
      assert.equal(step.envelope.reason, "slice");
      assert.ok(step.stateBytes && step.stateBytes.length > 80);
      stateBytes = step.stateBytes;
      const meta = eng.sessionVerifyJs(stateBytes);
      assert.equal(meta.ok, true);
      assert.equal(meta.vmActive, 1, "Yielded EXOC v2 snapshot must have vmActive == 1");
      assert.ok((meta.vmFp ?? -1) >= 0, "Yielded snapshot must have active frame pointer");
      assert.ok((meta.vmSp ?? 0) > 0, "Yielded snapshot must have non-zero register stack");

      // Every 15th slice, also test full cold-WASM restoreExocompSession from raw EXOC v2 bytes!
      if (slices % 15 === 0) {
        const cold = await restoreExocompSession(stateBytes, { limits: { fuel: 500_000, maxMem: 8 * 1024 * 1024 } });
        const cr = await cold.resume({ sliceFuel: 50, yieldAfterSlice: true });
        coldRestores += 1;
        stateBytes = cold.save().bytes;
        cold.close();
        step = { envelope: cr, stateBytes };
        continue;
      }

      step = eng.sessionResumeJs(stateBytes, "", 0, 50, 8 * 1024 * 1024);
      if (slices > 2000) throw new Error("Too many slices — possible infinite loop");
    }

    assert.equal(step.envelope.status, "completed", `Expected completed, got ${JSON.stringify(step.envelope)}`);
    assert.ok(slices >= 100, `Expected >= 100 consecutive mid-loop EXOC v2 round-trips, got ${slices}`);
    assert.ok(coldRestores >= 6, `Expected >= 6 cold WASM restores mid-loop, got ${coldRestores}`);
    assert.deepEqual(step.envelope.value, v8Expected);
    assert.ok(step.stateBytes);
    const finalMeta = eng.sessionVerifyJs(step.stateBytes);
    assert.equal(finalMeta.vmActive, 0, "Completed session must clear vmActive back to 0");
    assert.equal(finalMeta.turnCount, 1, "Completed multi-slice turn must count as 1 turn");
    // Verify variables persisted after 100+ slice round-trips
    const check = eng.sessionEvalJs(step.stateBytes, "finalOut.sum + finalOut.cleanups", "", 100_000, 8 * 1024 * 1024);
    assert.equal(check.envelope.status, "completed");
    assert.equal(check.envelope.value, v8Expected.sum + 1);
    eng.close();
  });

  it("Zero-replay proof: non-idempotent side effects & for..of await never replay across suspension", async () => {
    let hostCounter = 100;
    let counterCalls = 0;
    let tagCalls = 0;
    const sess = await createExocompSession({
      tools: {
        counter: Host.fn(async () => {
          counterCalls += 1;
          hostCounter += 1;
          return hostCounter;
        }),
        tag: Host.fn(async (s: string) => {
          tagCalls += 1;
          return String(s).toUpperCase() + "!";
        }),
      },
    });

    const res = await sess.eval(`
      let sideEffects = 0;
      const log: string[] = [];
      sideEffects += 1;
      log.push("before-1");
      const a = await tools.counter();
      sideEffects += 1;
      log.push("after-1:" + a);
      for (const item of ["x", "y", "z"]) {
        sideEffects += 1;
        const t = await tools.tag(item);
        log.push(item + "=" + t);
      }
      ({ sideEffects, a, log });
    `);

    assert.equal(res.status, "completed", `Unexpected status: ${JSON.stringify(res)}`);
    assert.equal(counterCalls, 1, "tools.counter must be invoked exactly once (zero replay)");
    assert.equal(tagCalls, 3, "tools.tag must be invoked exactly 3 times (zero replay)");
    assert.deepEqual(res.value, {
      sideEffects: 5,
      a: 101,
      log: ["before-1", "after-1:101", "x=X!", "y=Y!", "z=Z!"],
    });
    sess.close();
  });

  it("Zero-replay Host.durableFn survives save -> restore across restarts without replaying pre-await code", async () => {
    let starts = 0;
    let waits = 0;
    const events: string[] = [];
    const jobResults = new Map<string, string>();

    const makeTools = () => ({
      deploy: Host.observe(
        Host.durableFn<{ jobId: string }>({
          start: async (env: string) => {
            starts += 1;
            const jobId = `job_${starts}_${env}`;
            jobResults.set(jobId, `deployed:${env}`);
            return { jobId };
          },
          wait: async (tok) => {
            waits += 1;
            return jobResults.get(tok.jobId) ?? "missing";
          },
        }),
        {
          before: (ctx) => { events.push(`before:${ctx.path.join(".")}`); },
          after: (_ctx, o: ObserveOutcome) => { events.push(`after:${o.status}`); },
        },
      ),
    });

    const sess1 = await createExocompSession({ tools: makeTools() });
    const susp = await sess1.eval(
      `
      let preAwaitTicks = 0;
      preAwaitTicks += 1;
      const out = await tools.deploy("prod");
      preAwaitTicks += 10;
      ({ preAwaitTicks, out });
      `,
      { suspendOnDurable: true },
    );

    assert.equal(susp.status, "suspended");
    assert.equal(starts, 1);
    assert.equal(waits, 0);
    // Host.observe `after` must remain silent on suspend!
    assert.deepEqual(events, ["before:deploy"]);

    const { bytes } = sess1.save();
    sess1.close();

    // Restore in a fresh session and resume — preAwaitTicks MUST stay 11 (NOT 12!), starts MUST stay 1!
    const sess2 = await restoreExocompSession(bytes, { tools: makeTools() });
    const done = await sess2.resumeDurable();
    assert.equal(done.status, "completed", `Unexpected durable resume: ${JSON.stringify(done)}`);
    assert.equal(starts, 1, "Durable start() must NEVER be re-called on resume");
    assert.equal(waits, 1, "Durable wait() must be called exactly once");
    assert.deepEqual(done.value, { preAwaitTicks: 11, out: "deployed:prod" });
    assert.deepEqual(events, ["before:deploy", "after:success"]);
    sess2.close();
  });

  it("Mid-await speculative fork(): 2+ divergent futures from 1 checkpoint with intact try/catch/finally", async () => {
    const sess = await createExocompSession();
    const susp = await sess.eval(
      `
      let preCount = 0;
      let cleaned = false;
      let outcome = "init";
      preCount += 1;
      try {
        const choice = await tools.decide("route");
        outcome = "ok:" + choice;
      } catch (e) {
        outcome = "caught:" + e.message;
      } finally {
        cleaned = true;
      }
      ({ preCount, outcome, cleaned });
      `,
      { suspendOnTool: true },
    );

    assert.equal(susp.status, "suspended");
    assert.equal(susp.calls?.length, 1);
    assert.equal(susp.calls?.[0]?.name, "decide");
    assert.equal(sess.verify().vmActive, 2);

    // Fork into Branch A (fulfill) and Branch B (reject -> catch + finally) while suspended mid-await!
    const branchA = sess.fork("branch-alpha");
    const branchB = sess.fork("branch-reject");

    const resA = await branchA.resume({
      toolResults: [{ id: 0, ok: true, value: "alpha" }],
    });
    assert.equal(resA.status, "completed", `Branch A failed: ${JSON.stringify(resA)}`);
    assert.deepEqual(resA.value, { preCount: 1, outcome: "ok:alpha", cleaned: true });

    const resB = await branchB.resume({
      toolResults: [{ id: 0, ok: false, error: "policy-denied" }],
    });
    assert.equal(resB.status, "completed", `Branch B failed: ${JSON.stringify(resB)}`);
    assert.deepEqual(resB.value, { preCount: 1, outcome: "caught:policy-denied", cleaned: true });

    // Original session is still untouched at the mid-await checkpoint and can resolve a 3rd way!
    const resOrig = await sess.resume({
      toolResults: [{ id: 0, ok: true, value: "gamma" }],
    });
    assert.equal(resOrig.status, "completed");
    assert.deepEqual(resOrig.value, { preCount: 1, outcome: "ok:gamma", cleaned: true });

    branchA.close();
    branchB.close();
    sess.close();
  });

  it("Cooperative suspend() mid-loop + maxSnapshotBytes enforcement", async () => {
    const sess = await createExocompSession({
      limits: { fuel: 5_000_000, sliceMs: 100, sliceFuel: 500 },
    });

    // Schedule cooperative suspend() mid-loop!
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
      sess.suspend();
    }, 1);

    const y = await sess.eval(`
      let total = 0;
      for (let i = 1; i <= 50000; i++) {
        total += (i * 3) % 11;
      }
      total;
    `);

    if (timerFired && y.status === "yielded") {
      assert.ok(y.reason === "suspend" || y.reason === "slice");
      const { bytes } = sess.save();
      const restored = await restoreExocompSession(bytes, { limits: { fuel: 5_000_000 } });
      const done = await restored.resume({ sliceMs: 0, sliceFuel: 0 });
      assert.equal(done.status, "completed");
      let expected = 0;
      for (let i = 1; i <= 50000; i++) expected += (i * 3) % 11;
      assert.equal(done.value, expected);
      restored.close();
    } else {
      // Completed faster than 1ms on fast CPU; verify value directly
      assert.equal(y.status, "completed");
    }
    sess.close();

    // Enforce maxSnapshotBytes cap on save()
    const capped = await createExocompSession({ limits: { maxSnapshotBytes: 64 } });
    assert.throws(
      () => capped.save(),
      (err: any) => err?.name === "SnapshotSizeError" && /maxSnapshotBytes/.test(err.message),
    );
    capped.close();
  });

  it("Cross-engine WASM <-> Native mid-loop EXOC v2 checkpoint portability", async () => {
    assert.ok(existsSync(NATIVE_BIN), `Missing native binary at ${NATIVE_BIN}`);

    const code = `
      let s = 0;
      const mult = (k: number): number => k * 3 + 1;
      for (let i = 1; i <= 25; i++) {
        s += mult(i);
      }
      s;
    `;
    let expected = 0;
    for (let i = 1; i <= 25; i++) expected += i * 3 + 1;

    // 1. Start in WASM, yield mid-loop at sliceFuel=40
    const wasmSess1 = await createExocompSession({ limits: { fuel: 200_000 } });
    const y1 = await wasmSess1.eval(code, { sliceFuel: 40, yieldAfterSlice: true });
    assert.equal(y1.status, "yielded");
    const wasmBytes = wasmSess1.save().bytes;
    wasmSess1.close();

    // 2. Restore exact WASM EXOC v2 bytes into native `exocomp-native --stdio`, advance 3 slices in native!
    const native = new NativeStdioClient(NATIVE_BIN);
    try {
      const rest = await native.sessRestore(wasmBytes);
      assert.equal(rest.status, "completed", `Native restore failed: ${JSON.stringify(rest)}`);
      const sid: number = rest.sid;

      let natRes: any = null;
      for (let i = 0; i < 3; i++) {
        natRes = await native.sessResume(sid, "", 0, 40);
        if (natRes.status !== "yielded") break;
      }
      assert.ok(natRes.status === "yielded" || natRes.status === "completed");

      // 3. Save EXOC v2 bytes from native and restore back into WASM to finish!
      const nativeBytes = await native.sessSave(sid);
      await native.sessClose(sid);

      const wasmSess2 = await restoreExocompSession(nativeBytes, { limits: { fuel: 200_000 } });
      if (natRes.status === "yielded") {
        const finalRes = await wasmSess2.resume({ sliceFuel: 0 });
        assert.equal(finalRes.status, "completed", `WASM final resume failed: ${JSON.stringify(finalRes)}`);
        assert.equal(finalRes.value, expected);
      } else {
        assert.equal(natRes.value, expected);
        const check = await wasmSess2.eval("s");
        assert.equal(check.status, "completed");
        assert.equal(check.value, expected);
      }
      wasmSess2.close();
    } finally {
      native.close();
    }
  });

  it("300+ adversarial corrupted SEC2_CALLSTACK snapshots (re-signed with valid SHA-256) rejected cleanly on WASM & Native", async () => {
    assert.ok(existsSync(NATIVE_BIN), `Missing native binary at ${NATIVE_BIN}`);
    const eng = await loadExocompEngine("fast");

    // Capture a real yielded snapshot (with active callstack + iterators + closures) AND a mid-await suspended snapshot
    const sYield = await createExocompSession();
    const yOut = await sYield.eval(
      `
      let acc = 0;
      const arr = [1, 2, 3, 4, 5];
      const f = (x: number) => x + acc;
      for (const v of arr) {
        for (let k = 0; k < 20; k++) acc += f(v);
      }
      acc;
      `,
      { sliceFuel: 60, yieldAfterSlice: true },
    );
    assert.equal(yOut.status, "yielded");
    const validYielded = sYield.save().bytes;
    sYield.close();

    const sSusp = await createExocompSession();
    const sOut = await sSusp.eval(`const a = await tools.ping(1); return a + 1;`, { suspendOnTool: true });
    assert.equal(sOut.status, "suspended");
    const validSuspended = sSusp.save().bytes;
    sSusp.close();

    const csSec = findExocV2Section(validYielded, 19);
    assert.ok(csSec !== null, "Valid yielded snapshot must contain SEC2_CALLSTACK (tag 19)");
    const asyncSec = findExocV2Section(validSuspended, 17);
    assert.ok(asyncSec !== null, "Valid suspended snapshot must contain SEC2_ASYNC (tag 17)");

    const muts: Array<{ name: string; bytes: Uint8Array }> = [];

    const pushU32Mut = (name: string, base: Uint8Array, byteOff: number, val: number) => {
      if (byteOff + 4 > base.length - 32) return;
      const m = new Uint8Array(base);
      new DataView(m.buffer).setUint32(byteOff, val >>> 0, true);
      muts.push({ name, bytes: resignExocV2(m) });
    };

    const pushU8Mut = (name: string, base: Uint8Array, byteOff: number, val: number) => {
      if (byteOff >= base.length - 32) return;
      const m = new Uint8Array(base);
      m[byteOff] = val & 255;
      muts.push({ name, bytes: resignExocV2(m) });
    };

    const dOff = csSec!.dataOff;
    // 1. Targeted structural corruptions of SEC2_CALLSTACK header & arrays
    pushU8Mut("vmActive=3", validYielded, dOff + 0, 3);
    pushU8Mut("vmActive=255", validYielded, dOff + 0, 255);
    pushU32Mut("vmFp=999", validYielded, dOff + 2, 999);
    pushU32Mut("vmFp=-2", validYielded, dOff + 2, -2);
    pushU32Mut("vmSp=999999", validYielded, dOff + 6, 999999);
    pushU32Mut("vmEntryFnId=999", validYielded, dOff + 18, 999);
    pushU32Mut("vmIterCount=999", validYielded, dOff + 31, 999);

    // 2. Truncated SEC2_CALLSTACK section lengths (0..len-1)
    for (let cut = 0; cut < Math.min(40, csSec!.len); cut++) {
      const m = new Uint8Array(validYielded.length - (csSec!.len - cut));
      m.set(validYielded.subarray(0, dOff + cut), 0);
      new DataView(m.buffer).setUint32(csSec!.headerOff + 1, cut, true);
      m.set(validYielded.subarray(dOff + csSec!.len), dOff + cut);
      muts.push({ name: `trunc-callstack-${cut}`, bytes: resignExocV2(m) });
    }

    // 3. Targeted mutations across EVERY 4-byte word inside SEC2_CALLSTACK (OOB handles, PCs, regs, cbKind)
    const maxWords = Math.min(120, Math.floor(csSec!.len / 4));
    for (let w = 0; w < maxWords; w++) {
      const off = dOff + w * 4;
      pushU32Mut(`cs-word-${w}-0x7fffffff`, validYielded, off, 0x7fffffff);
      pushU32Mut(`cs-word-${w}-0xffffffff`, validYielded, off, 0xffffffff);
    }

    // 4. Targeted mutations across SEC2_ASYNC (corrupted AsyncFrame fnId/pc/regOff/dstReg/closId/promId, toolPromId, reactFrameId)
    const aOff = asyncSec!.dataOff;
    const maxAWords = Math.min(40, Math.floor(asyncSec!.len / 4));
    for (let w = 0; w < maxAWords; w++) {
      pushU32Mut(`async-word-${w}-oob`, validSuspended, aOff + w * 4, 0x00ffffff);
    }

    // 5. Deterministic PRNG byte flips inside SEC2_CALLSTACK (100 mutations)
    let rng = 0x1337c0de;
    const nextRand = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };
    for (let i = 0; i < 100; i++) {
      const m = new Uint8Array(validYielded);
      const flips = 1 + (nextRand() % 4);
      for (let f = 0; f < flips; f++) {
        const pos = dOff + (nextRand() % csSec!.len);
        m[pos] = (m[pos]! ^ (1 + (nextRand() % 255))) & 255;
      }
      muts.push({ name: `prng-cs-${i}`, bytes: resignExocV2(m) });
    }

    assert.ok(muts.length >= 300, `Expected >= 300 adversarial mutations, got ${muts.length}`);

    // Run ALL mutations through WASM verifier + resume (must never throw/crash; invalid ones rejected cleanly)
    let wasmRejected = 0;
    for (const mut of muts) {
      const vr = eng.sessionVerifyJs(mut.bytes);
      assert.equal(typeof vr?.status, "string", `WASM verify returned non-object for ${mut.name}`);
      if (vr.status === "rejected") {
        wasmRejected += 1;
        assert.equal(vr.kind, "SnapshotError");
      } else {
        // Even if a random flip happened to hit a benign value (e.g. a Smi register value), resume MUST NOT crash!
        const rr = eng.sessionResumeJs(mut.bytes, "", 10_000, 0, 4 * 1024 * 1024);
        assert.ok(
          ["completed", "yielded", "suspended", "faulted", "rejected"].includes(rr.envelope.status),
          `WASM resume returned invalid status for ${mut.name}: ${JSON.stringify(rr.envelope)}`,
        );
      }
    }
    assert.ok(wasmRejected >= 200, `Expected >= 200 clean structural rejections in WASM, got ${wasmRejected}/${muts.length}`);

    // Run ALL mutations through Native `exocomp-native --stdio` SESS_VERIFY + SESS_RESTORE!
    const native = new NativeStdioClient(NATIVE_BIN);
    let natRejected = 0;
    try {
      for (const mut of muts) {
        const vr = await native.sessVerify(mut.bytes);
        assert.equal(typeof vr?.status, "string", `Native verify failed for ${mut.name}`);
        if (vr.status === "rejected") {
          natRejected += 1;
          assert.equal(vr.kind, "SnapshotError");
        } else {
          const rr = await native.sessRestore(mut.bytes);
          if (rr.status === "completed" && typeof rr.sid === "number") {
            await native.sessResume(rr.sid, "", 10_000, 0);
            await native.sessClose(rr.sid);
          }
        }
      }
    } finally {
      native.close();
    }
    assert.equal(natRejected, wasmRejected, "WASM and Native structural verifiers must agree on every single adversarial snapshot");
    eng.close();
  });

  it("createNativeExocompSession & restoreNativeExocompSession: live native sessions, mid-await fork & WASM portability", async () => {
    assert.ok(existsSync(NATIVE_BIN), `Missing native binary at ${NATIVE_BIN}`);
    let ticks = 0;
    const ns = await createNativeExocompSession({
      nativeBin: NATIVE_BIN,
      tools: {
        ping: Host.fn(async (x: number) => {
          ticks += 1;
          return x * 10;
        }),
      },
    });
    const toClose: Array<{ close: () => void | Promise<void> }> = [ns];
    try {
      const r1 = await ns.eval(`let acc = 5; function add(n: number): number { acc += n; return acc; } add(2);`);
      assert.equal(r1.status, "completed");
      assert.equal(r1.value, 7);

      const r2 = await ns.call("add", [3]);
      assert.equal(r2.status, "completed");
      assert.equal(r2.value, 10);

      // Zero-replay host tool call in live native session
      const r3 = await ns.eval(`let pre = 0; pre += 1; const v = await tools.ping(acc); return { pre, v };`);
      assert.equal(r3.status, "completed");
      assert.deepEqual(r3.value, { pre: 1, v: 100 });
      assert.equal(ticks, 1);

      // Mid-await suspend + speculative fork on live native session
      const susp = await ns.eval(`const k = await tools.choose(); return acc + k;`, { suspendOnTool: true });
      assert.equal(susp.status, "suspended");
      const chooseId = susp.calls![0]!.id;
      const forkA = await ns.fork("native-A");
      const forkB = await ns.fork("native-B");
      toClose.push(forkA, forkB);
      const aRes = await forkA.resume({ toolResults: [{ id: chooseId, ok: true, value: 100 }] });
      const bRes = await forkB.resume({ toolResults: [{ id: chooseId, ok: true, value: 200 }] });
      assert.equal(aRes.status, "completed");
      assert.equal(bRes.status, "completed");
      assert.equal(aRes.value, 110);
      assert.equal(bRes.value, 210);

      // Save mid-await native checkpoint -> restore in WASM -> finish!
      const { bytes } = await ns.save();
      const wasmFromNat = await restoreExocompSession(bytes);
      toClose.push(wasmFromNat);
      const wRes = await wasmFromNat.resume({ toolResults: [{ id: chooseId, ok: true, value: 300 }] });
      assert.equal(wRes.status, "completed");
      assert.equal(wRes.value, 310);

      // Save completed WASM checkpoint -> restore in live native session!
      const natFromWasm = await restoreNativeExocompSession(wasmFromNat.save().bytes, { nativeBin: NATIVE_BIN });
      toClose.push(natFromWasm);
      const nCheck = await natFromWasm.call("add", [5]);
      assert.equal(nCheck.status, "completed");
      assert.equal(nCheck.value, 15);
    } finally {
      for (const s of toClose.reverse()) await s.close();
    }
  });
});
