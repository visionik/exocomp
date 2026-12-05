import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import vm from "node:vm";
import { createExocompSandbox, createExocompSession } from "../src/sdk.ts";

const NATIVE_BIN = path.resolve(process.cwd(), "native/jit/exocomp-native");

function runV8(code: string): unknown {
  // Wrap in IIFE so top-level `return` and `const` work identically to Exocomp
  return vm.runInNewContext(`(async () => {\n${code}\n})()`, {
    URL,
    URLSearchParams,
    Headers,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    structuredClone,
  });
}

function runNative(code: string): any {
  const out = execFileSync(NATIVE_BIN, ["eval", "--mode", "dyn", "-e", code], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return JSON.parse(out.trim());
}

test("Phase 4 ES2023+/Web pure-data conformance: 100% parity vs Node.js V8 (WASM + Native)", async () => {
  const exo = await createExocompSandbox({ fuelLimit: 50_000_000 });

  const cases: Array<{ name: string; code: string; v8Skip?: boolean }> = [
    {
      name: "object & class getters/setters + inheritance",
      code: `
        const box = {
          _v: 10,
          get value() { return this._v * 2; },
          set value(x) { this._v = x + 1; },
        };
        const r1 = box.value;
        box.value = 20;
        const r2 = box.value;

        class Base {
          constructor(n) { this._n = n; }
          get doubled() { return this._n * 2; }
          set doubled(v) { this._n = v / 2; }
        }
        class Derived extends Base {
          get tripled() { return this._n * 3; }
        }
        const d = new Derived(7);
        const r3 = d.doubled;
        d.doubled = 30;
        return [r1, r2, r3, d.doubled, d.tripled];
      `,
    },
    {
      name: "Array.from({ length }, mapFn) + Array.from(Set/String)",
      code: `
        const a = Array.from({ length: 8 }, (_, i) => i * i);
        const b = Array.from("abc", (ch, i) => ch + i);
        const s = new Set([10, 20, 30]);
        const c = Array.from(s, (v) => v + 1);
        return { a, b, c };
      `,
    },
    {
      name: "generators: for..of + infinite drop/take/toArray",
      code: `
        function* range(n) {
          for (let i = 0; i < n; i++) yield i * 2;
        }
        let sum = 0;
        for (const x of range(6)) sum += x;

        function* nats() {
          let i = 0;
          while (true) yield i++;
        }
        const sliced = nats().drop(5).take(4).toArray();
        const looped = [];
        for (const v of nats().drop(10).take(3)) looped.push(v);
        return { sum, sliced, looped };
      `,
    },
    {
      name: "async function* + for await..of",
      code: `
        async function* asyncRange(n) {
          for (let i = 1; i <= n; i++) {
            const v = await Promise.resolve(i * 10);
            yield v;
          }
        }
        const items = [];
        for await (const x of asyncRange(4)) items.push(x);

        const fromProms = [];
        for await (const p of [Promise.resolve("a"), Promise.resolve("b"), "c"]) {
          fromProms.push(p);
        }

        const g = asyncRange(2);
        const first = await g.next();
        return { items, fromProms, firstVal: first.value, firstDone: first.done };
      `,
    },
    {
      name: "atob & btoa round-trip",
      code: `
        const enc1 = btoa("Hello, Exocomp!");
        const dec1 = atob(enc1);
        const enc2 = btoa("a");
        const dec2 = atob(enc2);
        const enc3 = btoa("ab");
        const dec3 = atob(enc3);
        const enc4 = btoa("");
        const dec4 = atob(enc4);
        return { enc1, dec1, enc2, dec2, enc3, dec3, enc4, dec4 };
      `,
    },
    {
      name: "Uint8Array base64 & hex helpers",
      v8Skip: typeof (Uint8Array.prototype as any).toBase64 !== "function",
      code: `
        const u = new Uint8Array([0x48, 0x69, 0x21, 0x00, 0xff]);
        const b64 = u.toBase64();
        const hex = u.toHex();
        const fromB = Array.from(Uint8Array.fromBase64(b64));
        const fromH = Array.from(Uint8Array.fromHex(hex));
        return { b64, hex, fromB, fromH };
      `,
    },
    {
      name: "structuredClone deep + cyclic + Map/Set/TypedArray/Date/RegExp",
      code: `
        const src = {
          n: 42,
          s: "ok",
          arr: [1, { k: true }],
          m: new Map([["a", 1], ["b", 2]]),
          st: new Set([3, 4]),
          u8: new Uint8Array([7, 8, 9]),
          d: new Date(1700000000000),
          re: /foo\\d+/gi,
        };
        const cloned = structuredClone(src);
        src.arr[1].k = false;
        src.u8[0] = 99;
        src.m.set("a", 999);

        const cyc = { name: "root" };
        cyc.self = cyc;
        const cycClone = structuredClone(cyc);
        let threwFn = false;
        try { structuredClone(() => 1); } catch (e) { threwFn = true; }
        return {
          k: cloned.arr[1].k,
          u80: cloned.u8[0],
          u8len: cloned.u8.length,
          mA: cloned.m.get("a"),
          stHas: cloned.st.has(4),
          dt: cloned.d.getTime(),
          reTest: cloned.re.test("FOO123"),
          cycSame: cycClone.self === cycClone && cycClone !== cyc,
          threwFn,
        };
      `,
    },
    {
      name: "Headers case-insensitive CRUD + append + entries",
      code: `
        const h = new Headers({ "Content-Type": "application/json", "X-Custom": "one" });
        h.append("x-custom", "two");
        const ct = h.get("content-type");
        const xc = h.get("X-CUSTOM");
        const hasMissing = h.has("missing");
        h.set("Accept", "text/plain");
        h.delete("content-type");
        const afterDel = h.get("Content-Type");
        const h2 = new Headers([["A", "1"], ["a", "2"]]);
        return {
          ct,
          xc,
          hasMissing,
          afterDel,
          acc: h.get("accept"),
          a2: h2.get("A"),
          keys: Array.from(h.keys()).sort(),
        };
      `,
    },
    {
      name: "tagged template literals with .raw + String.raw",
      code: `
        function tag(strings, ...vals) {
          return {
            cooked0: strings[0],
            cooked1: strings[1],
            raw0: strings.raw[0],
            raw1: strings.raw[1],
            vals,
          };
        }
        const t1 = tag\`line1\\n\${42}\\tline2\`;
        const obj = {
          prefix: "P:",
          fmt(s, v) { return this.prefix + s.raw[0] + v + s.raw[1]; },
        };
        const t2 = obj.fmt\`a\\nb=\${7}!\`;
        const t3 = String.raw\`C:\\Users\\\${"neo"}\\n\`;
        return { t1, t2, t3 };
      `,
    },
    {
      name: "Error cause + array.length truncation",
      code: `
        const root = new Error("root-boom");
        const wrapped = new TypeError("outer", { cause: root });
        const arr = [1, 2, 3, 4, 5];
        arr.length = 2;
        return {
          msg: wrapped.message,
          causeMsg: wrapped.cause.message,
          arr,
        };
      `,
    },
    {
      name: "URL + URLSearchParams + TextEncoder/TextDecoder",
      code: `
        const u = new URL("https://example.com:8080/a/b?x=1&y=2#frag");
        const sp = new URLSearchParams("k=v1&k=v2&z=9");
        const enc = new TextEncoder().encode("hello");
        const dec = new TextDecoder().decode(enc);
        return {
          host: u.host,
          pathname: u.pathname,
          hash: u.hash,
          kAll: sp.getAll("k"),
          encLen: enc.length,
          dec,
        };
      `,
    },
  ];

  for (const tc of cases) {
    const wasmRes = await exo.eval(tc.code);
    assert.equal(wasmRes.status, "completed", `WASM failed on ${tc.name}: ${JSON.stringify(wasmRes)}`);

    const nativeRes = runNative(tc.code);
    assert.equal(nativeRes.status, "completed", `Native failed on ${tc.name}: ${JSON.stringify(nativeRes)}`);
    assert.deepEqual(nativeRes.value, wasmRes.value, `Native vs WASM mismatch on ${tc.name}`);

    if (!tc.v8Skip) {
      const v8Val = JSON.parse(JSON.stringify(await runV8(tc.code)));
      assert.deepEqual(wasmRes.value, v8Val, `Exocomp vs V8 mismatch on ${tc.name}`);
    } else if (tc.name.includes("base64")) {
      // Even on Node versions without Uint8Array.prototype.toBase64, verify exact values
      assert.deepEqual(wasmRes.value, {
        b64: "SGkhAP8=",
        hex: "48692100ff",
        fromB: [0x48, 0x69, 0x21, 0x00, 0xff],
        fromH: [0x48, 0x69, 0x21, 0x00, 0xff],
      });
    }
  }
});

test("Phase 4 static import & require() map cleanly to host tool namespaces while dynamic import() stays forbidden", async () => {
  const exo = await createExocompSandbox({ fuelLimit: 10_000_000 });

  // Dynamic import() MUST remain forbidden at compile time
  const dynImp = await exo.eval(`const m = import("fs"); return m;`);
  assert.equal(dynImp.status, "rejected");
  assert.match(dynImp.message ?? "", /Dynamic import\(\) is forbidden/i);

  // Static import + require() map to host tool namespaces with zero ambient syscalls
  const res = await exo.runAgent(
    `
      import type { Foo } from "types";
      import * as db from "db";
      import { ping as doPing } from "tools";
      const kv = require("kv");
      const a = await db.query({ sql: "SELECT 1" });
      const b = await doPing("hi");
      const c = await kv.get("k1");
      return { a, b, c };
    `,
    {
      "db.query": ({ sql }: any) => ({ rows: [sql] }),
      ping: (msg: string) => `pong:${msg}`,
      "kv.get": (k: string) => `val:${k}`,
    }
  );
  assert.equal(res.status, "completed", `import/require failed: ${JSON.stringify(res)}`);
  assert.deepEqual(res.value, {
    a: { rows: ["SELECT 1"] },
    b: "pong:hi",
    c: "val:k1",
  });
});

test("Phase 4 Headers & Uint8Array persist cleanly across EXOC v2 session snapshots", async () => {
  const sess = await createExocompSession();
  const t1 = await sess.eval(`
    const hdr = new Headers({ "X-Api": "v1" });
    hdr.append("x-api", "v2");
    const raw = Uint8Array.fromHex("deadbeef");
    const cloned = structuredClone({ tag: "persisted", arr: [1, 2, 3] });
    return [hdr.get("x-api"), raw.toHex(), cloned.tag];
  `);
  assert.equal(t1.status, "completed");
  assert.deepEqual(t1.value, ["v1, v2", "deadbeef", "persisted"]);

  const snap = sess.save();
  const fork = await sess.fork();
  const t2 = await fork.eval(`
    hdr.set("X-Branch", "forked");
    return [hdr.get("x-api"), hdr.get("x-branch"), raw.toBase64(), cloned.arr.length];
  `);
  assert.equal(t2.status, "completed");
  assert.deepEqual(t2.value, ["v1, v2", "forked", "3q2+7w==", 3]);

  // Original session is untouched
  const t3 = await sess.eval(`return hdr.has("x-branch");`);
  assert.equal(t3.status, "completed");
  assert.equal(t3.value, false);
  assert.ok((snap instanceof Uint8Array ? snap.byteLength : (snap as any).bytes?.byteLength ?? 0) > 64);
});
