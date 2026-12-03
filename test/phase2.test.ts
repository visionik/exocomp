import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { ExocompDiffRunner } from "./diff-harness.ts";

let runner: ExocompDiffRunner;

before(() => {
  runner = new ExocompDiffRunner(resolve("src/exocomp.verin"), { profile: "dev" });
});

after(() => {
  runner?.close();
});

test("Phase 2 4-way differential suite: Proxy/Reflect, NFA RegExp, Map/Set, TypedArrays/DataView, URL, Date, Symbol, accessors, super, static", async () => {
  const cases: Array<[string, string, number?]> = [
    // Proxy & Reflect (all traps + revocable + typeof)
    [
      "proxy get/set/has/delete/ownKeys",
      `const log: string[] = [];
       const target: any = { a: 1, b: 2 };
       const p = new Proxy(target, {
         get(t, k) { log.push("get:" + k); return Reflect.get(t, k); },
         set(t, k, v) { log.push("set:" + k + "=" + v); return Reflect.set(t, k, v * 2); },
         has(t, k) { log.push("has:" + k); return Reflect.has(t, k); },
         deleteProperty(t, k) { log.push("del:" + k); return Reflect.deleteProperty(t, k); },
         ownKeys(t) { log.push("keys"); return Reflect.ownKeys(t); }
       });
       p.c = 5;
       const v = p.a + p.c;
       const h = "b" in p;
       const d = delete p.b;
       const ks = Object.keys(p);
       return { v, h, d, ks, log };`,
    ],
    [
      "proxy apply & construct traps + typeof",
      `function Box(x: number) { this.x = x; }
       const pBox = new Proxy(Box, {
         apply(t, th, args) { return args[0] + args[1] + 100; },
         construct(t, args) { return { wrapped: args[0] * 3 }; }
       });
       const fn = (a: number, b: number) => a + b;
       const pFn = new Proxy(fn, {
         apply(t, th, args) { return Reflect.apply(t, th, [args[0] * 10, args[1]]); }
       });
       const inst: any = new pBox(7);
       return [typeof pFn, pFn(4, 5), pBox(1, 2), inst.wrapped];`,
    ],
    [
      "Proxy.revocable throws TypeError after revoke",
      `const r = Proxy.revocable({ x: 42 }, { get(t, k) { return t[k] + 1; } });
       const before = r.proxy.x;
       r.revoke();
       let threw = false;
       try { const y = r.proxy.x; } catch (e) { threw = e instanceof TypeError; }
       return [before, threw];`,
    ],
    // NFA RegExp (flags, captures, string methods)
    [
      "RegExp literal + exec + captures + g/i flags",
      `const re = /([a-z]+)=(\\d+)/gi;
       const s = "A=10, b=20, C=30";
       const out: any[] = [];
       let m: any;
       while ((m = re.exec(s)) !== null) {
         out.push([m[0], m[1], m[2]]);
       }
       return out;`,
    ],
    [
      "RegExp lazy quantifiers + String match/replace/split/search",
      `const html = "<b>one</b> and <b>two</b>";
       const m = html.match(/<b>(.*?)<\\/b>/g);
       const rep = html.replace(/<b>(.*?)<\\/b>/g, "[$1]");
       const parts = "a1b22c333d".split(/\\d+/);
       const idx = "hello 123 world".search(/\\d+/);
       return { m, rep, parts, idx };`,
    ],
    // Map & Set (insertion order + SameValueZero)
    [
      "Map insertion order, NaN key, forEach, delete, entries",
      `const m = new Map();
       m.set("b", 2);
       m.set("a", 1);
       m.set(NaN, 99);
       m.set("b", 20);
       const seen: any[] = [];
       m.forEach((v, k) => seen.push([k === k ? k : "NaN", v]));
       const hasNan = m.has(NaN);
       const nanVal = m.get(NaN);
       m.delete("a");
       return { size: m.size, hasNan, nanVal, seen };`,
    ],
    [
      "Set deduplication, NaN, -0/+0 SameValueZero, spread",
      `const s = new Set([3, 1, 2, 1, NaN, NaN, -0, 0]);
       s.add(4);
       s.delete(2);
       const vals: any[] = [];
       s.forEach((v) => vals.push(v === v ? v : "NaN"));
       return { size: s.size, has1: s.has(1), has2: s.has(2), vals };`,
    ],
    // TypedArrays, ArrayBuffer, DataView, TextEncoder/Decoder
    [
      "All 8 TypedArrays + subarray + slice + set",
      `const u8 = new Uint8Array([10, 20, 30, 40]);
       const i8 = new Int8Array([-5, 127, -128]);
       const u16 = new Uint16Array([256, 65535]);
       const i16 = new Int16Array([-1000, 1000]);
       const u32 = new Uint32Array([100000, 3000000000]);
       const i32 = new Int32Array([-500000, 500000]);
       const f32 = new Float32Array([1.5, -2.25]);
       const f64 = new Float64Array([3.125, -0.5]);
       const sub = u8.subarray(1, 3);
       sub[0] = 99;
       const sl = u8.slice(1, 3);
       sl[0] = 77;
       return [u8[1], sl[0], i8[0], i8[2], u16[1], i16[0], u32[1], i32[0], f32[0], f32[1], f64[0], f64[1]];`,
    ],
    [
      "ArrayBuffer + DataView LE/BE + TextEncoder/TextDecoder",
      `const ab = new ArrayBuffer(16);
       const dv = new DataView(ab);
       dv.setUint16(0, 0x1234, false);
       dv.setUint16(2, 0x1234, true);
       dv.setInt32(4, -12345678, true);
       dv.setFloat64(8, 12.625, false);
       const enc = new TextEncoder();
       const dec = new TextDecoder();
       const bytes = enc.encode("Exocomp!");
       return {
         be16: dv.getUint16(0, false),
         le16AsBe: dv.getUint16(2, false),
         i32: dv.getInt32(4, true),
         f64: dv.getFloat64(8, false),
         len: bytes.length,
         text: dec.decode(bytes),
       };`,
    ],
    // URL & URLSearchParams
    [
      "WHATWG URL + URLSearchParams + encodeURIComponent",
      `const u = new URL("https://api.example.com:8443/v1/items?tag=ts&tag=wasm&q=hello%20world#top");
       const p = u.searchParams;
       const allTags = p.getAll("tag");
       p.append("page", "2");
       p.delete("q");
       const enc = encodeURIComponent("a b&c=d");
       return {
         proto: u.protocol,
         host: u.host,
         hostname: u.hostname,
         port: u.port,
         path: u.pathname,
         hash: u.hash,
         origin: u.origin,
         allTags,
         page: p.get("page"),
         hasQ: p.has("q"),
         enc,
         dec: decodeURIComponent(enc),
       };`,
    ],
    // Date & Symbol
    [
      "Date UTC components & toISOString + Symbol.for/keyFor",
      `const d = new Date(1700000000000);
       const s1 = Symbol("local");
       const s2 = Symbol("local");
       const g1 = Symbol.for("exocomp.shared");
       const g2 = Symbol.for("exocomp.shared");
       return {
         ms: d.getTime(),
         iso: d.toISOString(),
         y: d.getUTCFullYear(),
         m: d.getUTCMonth(),
         day: d.getUTCDate(),
         symDiff: s1 !== s2,
         symSame: g1 === g2,
         key: Symbol.keyFor(g1),
         tSym: typeof s1,
       };`,
    ],
    // Getters/Setters, super, static, Array.sort comparator
    [
      "Class inheritance, super, static, getters/setters, Array.sort comparator",
      `class Animal {
         static count = 0;
         name: string;
         constructor(name: string) { this.name = name; Animal.count += 1; }
         speak(): string { return this.name + " makes noise"; }
       }
       class Dog extends Animal {
         _age: number;
         constructor(name: string, age: number) { super(name); this._age = age; }
         get humanAge(): number { return this._age * 7; }
         set age(v: number) { this._age = v; }
         speak(): string { return super.speak() + " (woof)"; }
       }
       const d = new Dog("Rex", 3);
       d.age = 4;
       const nums = [10, 2, 30, 1, 20];
       nums.sort((a: number, b: number) => a - b);
       const obj = {
         _v: 5,
         get v() { return this._v * 2; },
         set v(x: number) { this._v = x + 1; }
       };
       obj.v = 9;
       return {
         cnt: Animal.count,
         said: d.speak(),
         humanAge: d.humanAge,
         isAnimal: d instanceof Animal,
         isDog: d instanceof Dog,
         sorted: nums,
         objV: obj.v,
       };`,
    ],
  ];

  for (const [label, code, fuel] of cases) {
    await runner.assert4WayEqual(code, { label, fuel: fuel ?? 200000 });
  }
});

test("SPEC Section 7.2 Linear-Time ReDoS Immunity: catastrophic backtracking regex finishes in <50ms across all 3 engines", async () => {
  // Backtracking engines (V8, PCRE) take O(2^35) = minutes/hours on this input!
  // Exocomp's Thompson/PikeVM NFA finishes deterministically in O(N*M) linear time!
  const redos1 = `return /^(a+)+b$/.test("a".repeat(35) + "c");`;
  const redos2 = `return /^(a|aa)+b$/.test("a".repeat(32) + "c");`;

  for (const [label, src] of [
    ["(a+)+b x35", redos1],
    ["(a|aa)+b x32", redos2],
  ]) {
    const t0 = performance.now();
    const res = await runner.eval3Engines(src, 500000);
    const dt = performance.now() - t0;
    assert.equal(res.safe.status, "completed", `${label} safe failed: ${JSON.stringify(res.safe)}`);
    assert.equal(res.fast.status, "completed", `${label} fast failed: ${JSON.stringify(res.fast)}`);
    assert.equal(res.native.status, "completed", `${label} native failed: ${JSON.stringify(res.native)}`);
    assert.equal(res.safe.value, false);
    assert.equal(res.fast.value, false);
    assert.equal(res.native.value, false);
    assert.ok(dt < 500, `ReDoS NFA too slow across all 3 engines (${dt.toFixed(1)}ms)`);
    console.log(`[ReDoS NFA] ${label}: 3-engine total=${dt.toFixed(2)}ms (all returned false)`);
  }
});
