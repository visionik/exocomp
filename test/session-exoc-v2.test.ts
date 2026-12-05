/**
 * Phase 2 Verification: Stateful Code Mode REPL Sessions & EXOC v2 Binary Slab Snapshots / Fork
 *
 * Tests:
 *   1. True zero-replay REPL variable, function, closure, and class persistence across turns
 *   2. REPL final-expression completion values, explicit `return`, `const` protection & atomic rollback
 *   3. Psychoscript-compatible `sessionCall` on returned exports object & top-level functions
 *   4. Rich heap persistence across EXOC v2 save/restore (Map, Set, TypedArray, RegExp, Date, URL, Proxy)
 *   5. Instant O(1) `fork()` branching & time-travel checkpoint restore
 *   6. Round-trip durability gate (`EXOCOMP_ROUNDTRIP=1` style save -> verify -> restore every turn)
 *   7. 200+ adversarial corrupted/forged/truncated/overlong EXOC v2 snapshots (zero panics!)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { loadExocompEngine } from "../bin/exocomp.ts";

test("Phase 2.1: Stateful REPL variable, closure, class, and heap persistence (zero replay)", async () => {
  const eng = await loadExocompEngine("fast");
  try {
    let state = eng.sessionCreateJs(4 * 1024 * 1024, JSON.stringify({ agent: "exocomp-repl" }));
    assert.ok(state.length >= 80, `Initial EXOC v2 snapshot should be >=80B, got ${state.length}`);
    assert.equal(new TextDecoder().decode(state.subarray(0, 4)), "EXOC");

    const v0 = eng.sessionVerifyJs(state);
    assert.equal(v0.status, "completed");
    assert.equal(v0.ok, true);
    assert.equal(v0.version, 2);
    assert.equal(v0.turnCount, 0);
    assert.deepEqual(v0.metadata, { agent: "exocomp-repl" });

    const run = (code: string) => {
      const r = eng.sessionEvalJs(state, code, "", 1_000_000, 4 * 1024 * 1024);
      if (r.stateBytes) state = r.stateBytes;
      return r;
    };

    // Turn 1: declarations + final expression completion value
    const t1 = run(`const base: number = 10; let mult: number = 2; base * mult`);
    assert.equal(t1.envelope.status, "completed");
    assert.equal(t1.envelope.value, 20);

    // Turn 2: function referencing top-level mutable binding
    const t2 = run(`function compute(x: number): number { return base + x * mult; } compute(5)`);
    assert.equal(t2.envelope.status, "completed");
    assert.equal(t2.envelope.value, 20);

    // Turn 3: mutate `mult`, call Turn-2 function -> sees updated `mult`!
    const t3 = run(`mult = 7; compute(5)`);
    assert.equal(t3.envelope.status, "completed");
    assert.equal(t3.envelope.value, 45);

    // Turn 4: `const` reassignment fails with TypeError AND atomically rolls back!
    const preErrState = state;
    const t4 = run(`base = 999;`);
    assert.equal(t4.envelope.status, "faulted");
    assert.equal(t4.stateBytes, null, "Faulted turn must not mutate session state");
    assert.equal(state, preErrState);
    assert.equal(run(`base`).envelope.value, 10);

    // Turn 5: Private closure upvalue persisted across turns
    assert.equal(run(`const nextId = (() => { let id = 100; return () => ++id; })(); nextId()`).envelope.value, 101);
    assert.equal(run(`nextId()`).envelope.value, 102);
    assert.equal(run(`nextId()`).envelope.value, 103);

    // Turn 6: Destructuring declarations persist across turns
    assert.equal(run(`const [p, q] = [11, 22]; const { r, s } = { r: 33, s: 44 }; p + q + r + s`).envelope.value, 110);
    assert.equal(run(`p + s`).envelope.value, 55);

    // Turn 7: Classes + inheritance + static methods + instanceof persist across turns
    run(`
      class Animal {
        constructor(name: string) { this.name = name; }
        speak(): string { return this.name + ":sound"; }
        static kind(): string { return "animal"; }
      }
      class Dog extends Animal {
        constructor(name: string) { super(name); }
        speak(): string { return this.name + ":woof"; }
      }
      const rex = new Dog("Rex");
    `);
    const tClass = run(`[rex.speak(), rex instanceof Dog, rex instanceof Animal, Animal.kind()]`);
    assert.equal(tClass.envelope.status, "completed");
    assert.deepEqual(tClass.envelope.value, ["Rex:woof", true, true, "animal"]);

    // Turn 8: Rich stdlib heap objects (Map, Set, Float32Array, RegExp, Date, URL, Proxy)
    run(`
      const m = new Map([["a", 1], ["b", 2]]);
      const st = new Set([10, 20, 30]);
      const fa = new Float32Array(4); fa[0] = 1.5; fa[3] = 4.25;
      const re = /foo(\\d+)/g;
      const u = new URL("https://exocomp.dev/repl?mode=fast");
      const px = new Proxy({ x: 7 }, { get(t, k) { return k === "x" ? t.x * 10 : t[k]; } });
    `);
    const tRich = run(`[m.get("b"), st.has(20), fa[0] + fa[3], re.exec("foo42")[1], u.hostname, u.searchParams.get("mode"), px.x]`);
    assert.equal(tRich.envelope.status, "completed");
    assert.deepEqual(tRich.envelope.value, [2, true, 5.75, "42", "exocomp.dev", "fast", 70]);

    // Verify snapshot metadata & variables list
    const vFinal = eng.sessionVerifyJs(state);
    assert.equal(vFinal.ok, true);
    assert.ok(vFinal.vars.includes("base"));
    assert.ok(vFinal.vars.includes("nextId"));
    assert.ok(vFinal.vars.includes("Dog"));
    assert.ok(vFinal.vars.includes("rex"));
    assert.ok(vFinal.vars.includes("m"));
    assert.ok(vFinal.turnCount >= 12);
  } finally {
    eng.close();
  }
});

test("Phase 2.2: Psychoscript Session::call parity, O(1) fork(), and time-travel checkpoints", async () => {
  const eng = await loadExocompEngine("fast");
  try {
    let state = eng.sessionCreateJs(4 * 1024 * 1024, "null");

    // Initialize session returning exported methods (Psychoscript Session pattern)
    const init = eng.sessionEvalJs(
      state,
      `
        let count = 0;
        const log: number[] = [];
        return {
          add(n: number): number { count += n; log.push(count); return count; },
          summary() { return { count, len: log.length, last: log[log.length - 1] }; }
        };
      `,
      "",
      1_000_000,
      4 * 1024 * 1024,
    );
    assert.equal(init.envelope.status, "completed");
    assert.ok(init.stateBytes);
    state = init.stateBytes!;

    // Direct sessionCall (zero parsing!)
    const c1 = eng.sessionCallJs(state, "add", "[10]", "", 1_000_000, 4 * 1024 * 1024);
    assert.equal(c1.envelope.status, "completed");
    assert.equal(c1.envelope.value, 10);
    const checkpointAt10 = c1.stateBytes!;

    // Fork into Branch A and Branch B from exact same checkpointAt10!
    let branchA = new Uint8Array(checkpointAt10);
    let branchB = new Uint8Array(checkpointAt10);

    const a1 = eng.sessionCallJs(branchA, "add", "[5]", "", 1_000_000, 4 * 1024 * 1024);
    branchA = a1.stateBytes!;
    const a2 = eng.sessionCallJs(branchA, "summary", "[]", "", 1_000_000, 4 * 1024 * 1024);

    const b1 = eng.sessionCallJs(branchB, "add", "[100]", "", 1_000_000, 4 * 1024 * 1024);
    branchB = b1.stateBytes!;
    const b2 = eng.sessionCallJs(branchB, "summary", "[]", "", 1_000_000, 4 * 1024 * 1024);

    assert.deepEqual(a2.envelope.value, { count: 15, len: 2, last: 15 });
    assert.deepEqual(b2.envelope.value, { count: 110, len: 2, last: 110 });

    // Time-travel: original checkpointAt10 is still completely untouched!
    const orig = eng.sessionCallJs(checkpointAt10, "summary", "[]", "", 1_000_000, 4 * 1024 * 1024);
    assert.deepEqual(orig.envelope.value, { count: 10, len: 1, last: 10 });

    // Missing function throws clean TypeError without mutating state
    const bad = eng.sessionCallJs(checkpointAt10, "doesNotExist", "[]", "", 1_000_000, 4 * 1024 * 1024);
    assert.equal(bad.envelope.status, "faulted");
    assert.equal(bad.stateBytes, null);

    // Benchmark warm sessionCall round-trip (EXOC v2 deserialize + VM call + serialize + SHA-256)
    const t0 = performance.now();
    let benchState = checkpointAt10;
    for (let i = 0; i < 20; i++) {
      const r = eng.sessionCallJs(benchState, "add", "[1]", "", 1_000_000, 4 * 1024 * 1024);
      benchState = r.stateBytes!;
    }
    const avgMs = (performance.now() - t0) / 20;
    assert.equal(eng.sessionCallJs(benchState, "add", "[0]", "", 1_000_000, 4 * 1024 * 1024).envelope.value, 30);
    assert.ok(avgMs < 50, `Expected fast EXOC v2 sessionCall round-trip, got ${avgMs.toFixed(2)} ms`);
  } finally {
    eng.close();
  }
});

test("Phase 2.3: EXOCOMP_ROUNDTRIP=1 turn-by-turn durability & 200+ adversarial EXOC v2 fuzzing", async () => {
  const eng = await loadExocompEngine("fast");
  try {
    // 1. Round-trip 30 turns with save -> verify -> restore on EVERY turn
    let state = eng.sessionCreateJs(4 * 1024 * 1024, `{"roundtrip":true}`);
    let expectedSum = 0;
    const r0 = eng.sessionEvalJs(state, `let acc = 0; const items: number[] = [];`, "", 1_000_000, 4 * 1024 * 1024);
    state = r0.stateBytes!;
    for (let i = 1; i <= 30; i++) {
      // Independent engine verification of serialized bytes on every turn
      const ver = eng.sessionVerifyJs(state);
      assert.equal(ver.ok, true, `Turn ${i} snapshot verify failed: ${JSON.stringify(ver)}`);
      const res = eng.sessionEvalJs(
        state,
        `acc += ${i}; items.push(${i}); acc + items.length`,
        "",
        1_000_000,
        4 * 1024 * 1024,
      );
      expectedSum += i;
      assert.equal(res.envelope.status, "completed");
      assert.equal(res.envelope.value, expectedSum + i);
      state = res.stateBytes!;
    }

    // 2. Adversarial EXOC v2 fuzzer: 210 malformed/corrupted/forged snapshots -> ZERO panics!
    const validSnap = new Uint8Array(state);
    let seed = 0x51a7c0de;
    const nextU32 = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const badPayloads: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array(4),
      new Uint8Array(79),
      new Uint8Array(80), // all zeros
      validSnap.subarray(0, validSnap.length - 1), // truncated by 1 byte
      validSnap.subarray(0, 48), // header only
      new Uint8Array([...validSnap, 0x00]), // trailing byte
      new Uint8Array([...validSnap, 0xff, 0xfe, 0xfd]), // trailing bytes
    ];

    // Flip single bits across header, ROM hash, section headers, payloads, and trailing SHA-256
    for (let i = 0; i < 120; i++) {
      const copy = new Uint8Array(validSnap);
      const pos = i < 48 ? i : (i < 80 ? copy.length - 32 + (i - 48) : (nextU32() % copy.length));
      copy[pos] = copy[pos]! ^ (1 << (nextU32() & 7));
      badPayloads.push(copy);
    }

    // Random garbage buffers of various lengths
    for (let i = 0; i < 90; i++) {
      const len = 1 + (nextU32() % 512);
      const b = new Uint8Array(len);
      for (let j = 0; j < len; j++) b[j] = nextU32() & 255;
      if (i % 3 === 0 && len >= 8) {
        b[0] = 69; b[1] = 88; b[2] = 79; b[3] = 67; // "EXOC"
        b[4] = 2; b[5] = 0; b[6] = 0; b[7] = 0; // version 2
      }
      badPayloads.push(b);
    }

    assert.ok(badPayloads.length >= 210);
    for (let i = 0; i < badPayloads.length; i++) {
      const b = badPayloads[i]!;
      const vr = eng.sessionVerifyJs(b);
      assert.equal(vr.status, "rejected", `Bad EXOC v2 #${i} (len=${b.length}) was not rejected: ${JSON.stringify(vr)}`);
      assert.equal(vr.kind, "SnapshotError", `Bad EXOC v2 #${i} wrong kind: ${vr.kind}`);

      if (i < 40) {
        const er = eng.sessionEvalJs(b, "1 + 1", "", 100_000, 4 * 1024 * 1024);
        assert.equal(er.envelope.status, "rejected");
        assert.equal(er.stateBytes, null);
      }
    }
  } finally {
    eng.close();
  }
});
