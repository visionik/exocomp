import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ExocompDiffRunner,
  assertVerin3EnginesEqual,
  buildNativeBinary,
  llvmToolchain,
} from "./diff-harness.ts";

let runner: ExocompDiffRunner;

before(() => {
  runner = new ExocompDiffRunner(resolve("src/exocomp.verin"), { profile: "dev" });
});

after(() => {
  runner?.close();
});

// ============================================================================
// 100+ 4-Way Differential Tests:
//   Exocomp (Safe WASM == Fast i64 WASM == LLVM Native) == Node.js (V8)
// ============================================================================
const FOUR_WAY_CASES: Array<[string, string]> = [
  // --- 1. Primitives & Literals (10) ---
  ["001. undefined implicit return", ""],
  ["002. explicit undefined", "return undefined;"],
  ["003. null literal", "return null;"],
  ["004. booleans", "return [true, false];"],
  ["005. integer literals (dec/hex/bin/oct/sep)", "return [0, 42, -17, 0xff, 0b1010, 0o77, 1_000_000];"],
  ["006. float literals & scientific", "return [0.5, .25, 1.5e2, 2.5e-1, -3.75];"],
  ["007. special IEEE-754 numbers", "return [NaN, Infinity, -Infinity, 1 / 0, -1 / 0, 0 / 0];"],
  ["008. string literals & escapes", 'return ["hello", \'world\', "a\\nb\\tc\\"d\\\\e", "\\x41\\u0042"];'],
  ["009. template literals", 'const a = 6, b = 7; return `${a} * ${b} = ${a * b}`;'],
  ["010. nested template literals", 'const x = "hi"; return `[${`${x}!`}]`;'],

  // --- 2. Arithmetic & Bitwise & Unary Operators (15) ---
  ["011. basic arithmetic precedence", "return 2 + 3 * 4 - 10 / 2;"],
  ["012. modulo & negative modulo", "return [17 % 5, -17 % 5, 17 % -5, 5.5 % 2];"],
  ["013. exponentiation right-associative", "return [2 ** 10, 2 ** 3 ** 2, 9 ** 0.5, 2 ** -2];"],
  ["014. unary operators", "return [-5, +\"42\", +true, +false, +null, !0, !1, !\"\", !\"x\", ~0, ~5, void 123];"],
  ["015. bitwise ops & | ^", "return [0b1100 & 0b1010, 0b1100 | 0b1010, 0b1100 ^ 0b1010, -1 & 255];"],
  ["016. bit shifts << >> >>>", "return [1 << 10, -16 >> 2, -1 >>> 0, -1 >>> 24, 256 >> 3];"],
  ["017. Smi overflow to f64", "return 2147483647 + 1;"],
  ["018. Smi negative overflow to f64", "return -2147483648 - 1;"],
  ["019. string concatenation coercion", 'return ["a" + "b", "x" + 42, 1 + 2 + "3", "3" + 1 + 2, "" + true + null + undefined];'],
  ["020. prefix & postfix ++/--", "let x = 5; const a = x++; const b = ++x; const c = x--; const d = --x; return [a, b, c, d, x];"],
  ["021. compound assignments", "let x = 10; x += 5; x -= 3; x *= 4; x /= 6; x %= 5; x **= 3; return x;"],
  ["022. bitwise compound assignments", "let x = 15; x &= 6; x |= 9; x ^= 3; x <<= 2; x >>= 1; return x;"],
  ["023. logical assignments &&= ||= ??=", "let a = 0, b = 1, c = null, d = 5; a ||= 10; b &&= 20; c ??= 30; d ??= 40; return [a, b, c, d];"],
  ["024. comma operator", "let x = 0; const r = (x += 1, x += 2, x * 10); return [x, r];"],
  ["025. typeof operator including undeclared", 'const f = () => 1; return [typeof undefined, typeof null, typeof true, typeof 1, typeof "a", typeof {}, typeof [], typeof f, typeof neverDeclaredVar];'],

  // --- 3. Comparisons, Equality, Logical, Ternary (10) ---
  ["026. strict equality ===", 'return [1 === 1, 1 === "1", null === undefined, NaN === NaN, 0 === -0, "ab" === "a" + "b"];'],
  ["027. strict inequality !==", 'return [1 !== 2, 1 !== "1", NaN !== NaN, false !== 0];'],
  ["028. abstract equality ==", 'return [null == undefined, null == 0, 1 == "1", true == 1, false == "", false == 0, "0" == false, 1 != "2"];'],
  ["029. relational numeric & string", 'return [1 < 2, 2 <= 2, 3 > 2, 2 >= 3, "apple" < "banana", "a" <= "a", NaN < 1, NaN >= 1];'],
  ["030. short-circuit && ||", "let hit = 0; const bump = () => { hit++; return 1; }; const a = false && bump(); const b = true || bump(); const c = true && bump(); return [a, b, c, hit];"],
  ["031. nullish coalescing ??", 'return [null ?? "a", undefined ?? "b", 0 ?? "c", "" ?? "d", false ?? "e"];'],
  ["032. ternary conditional", "const f = (n) => n > 0 ? (n > 10 ? 'big' : 'small') : 'nonpos'; return [f(-1), f(0), f(5), f(20)];"],
  ["033. optional chaining ?. ?.[ ] ?.( )", "const o = { a: { b: [10, 20], fn: (x) => x + 1 } }; const n = null; return [o?.a?.b?.[1], o?.x?.y, n?.a, o?.a?.fn?.(5), n?.fn?.(5)];"],
  ["034. in operator", 'const o = { a: 1, b: undefined }; return ["a" in o, "b" in o, "c" in o, 0 in [10], 5 in [10]];'],
  ["035. delete operator", 'const o = { a: 1, b: 2, c: 3 }; const d = delete o.b; return [d, "b" in o, Object.keys(o), o.a + o.c];'],

  // --- 4. Control Flow & Loops (12) ---
  ["036. if / else if / else", "function g(x) { if (x < 0) return 'neg'; else if (x === 0) return 'zero'; else return 'pos'; } return [g(-3), g(0), g(7)];"],
  ["037. while loop sum", "let i = 1, s = 0; while (i <= 100) { s += i; i++; } return s;"],
  ["038. do..while loop", "let i = 0, s = 0; do { i++; s += i; } while (i < 5); return [i, s];"],
  ["039. for loop with break & continue", "let s = 0; for (let i = 0; i < 20; i++) { if (i % 2 === 0) continue; if (i > 11) break; s += i; } return s;"],
  ["040. nested loops with inner break", "let out = 0; for (let i = 0; i < 5; i++) { for (let j = 0; j < 5; j++) { if (j === 2) break; out += i * 10 + j; } } return out;"],
  ["041. switch with fallthrough & default", "function sw(x) { let r = ''; switch (x) { case 1: r += 'a'; case 2: r += 'b'; break; case 3: r += 'c'; break; default: r += 'd'; } return r; } return [sw(1), sw(2), sw(3), sw(9)];"],
  ["042. for..of over array", "let s = 0; for (const x of [10, 20, 30, 40]) { s += x; } return s;"],
  ["043. for..of over string", 'const out = []; for (const ch of "abc") { out.push(ch); } return out;'],
  ["044. for..in over object", "const o = { x: 1, y: 2, z: 3 }; const ks = []; for (const k in o) { ks.push(k); } return ks;"],
  ["045. block scoping let/const shadowing", "let x = 1; { let x = 2; { const x = 3; if (x !== 3) return -1; } if (x !== 2) return -2; } return x;"],
  ["046. var hoisting across blocks", "function f() { { var x = 42; } return x; } return f();"],
  ["047. function declaration hoisting", "return [even(6), odd(7), even(5)]; function even(n) { return n === 0 ? true : odd(n - 1); } function odd(n) { return n === 0 ? false : even(n - 1); }"],

  // --- 5. Functions, Closures, Upvalues, Recursion (14) ---
  ["048. recursive fibonacci", "function fib(n) { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(12);"],
  ["049. recursive factorial", "const fact = function f(n) { return n <= 1 ? 1 : n * f(n - 1); }; return fact(10);"],
  ["050. closure counter (mutable upvalue)", "function makeCounter(start) { let n = start; return () => { n += 1; return n; }; } const c1 = makeCounter(10); const c2 = makeCounter(100); return [c1(), c1(), c2(), c1()];"],
  ["051. shared upvalue across two closures", "function pair() { let v = 0; return { inc: (d) => { v += d; }, get: () => v }; } const p = pair(); p.inc(5); p.inc(7); return p.get();"],
  ["052. 3-level nested upvalue chain", "function a(x) { return function b(y) { return function c(z) { return x * 100 + y * 10 + z; }; }; } return a(3)(4)(5);"],
  ["053. arrow functions (expr & block body)", "const add = (a, b) => a + b; const mul = (a, b) => { const r = a * b; return r; }; const sq = x => x * x; return [add(2, 3), mul(4, 5), sq(6)];"],
  ["054. default parameters", "function greet(a = 10, b = a * 2) { return a + b; } return [greet(), greet(5), greet(5, 1), greet(undefined, 3)];"],
  ["055. rest parameters", "function sum(first, ...rest) { let s = first; for (const x of rest) s += x; return [s, rest.length]; } return [sum(1), sum(1, 2, 3, 4)];"],
  ["056. spread in function call", "function f(a, b, c, d) { return a + b * 10 + c * 100 + d * 1000; } const xs = [2, 3]; return f(1, ...xs, 4);"],
  ["057. method call `this` binding", "const obj = { factor: 3, scale(x) { return x * this.factor; } }; return obj.scale(14);"],
  ["058. higher-order function compose", "const compose = (f, g) => x => f(g(x)); const inc = x => x + 1; const dbl = x => x * 2; return compose(inc, dbl)(20);"],
  ["059. IIFE", "return ((x, y) => x * y)(6, 7);"],
  ["060. closure over mutated outer variable", "let x = 1; const get = () => x; x = 99; return get();"],
  ["061. closure returning closure mutating shared state", "function mk() { let s = 'a'; return () => () => { s += 'b'; return s; }; } const fn = mk()(); return [fn(), fn()];"],

  // --- 6. Objects, Arrays, Destructuring, Spread, Prototypes (14) ---
  ["062. object literal shorthand, computed keys, methods", "const k = 'dyn', x = 5; const o = { x, [k]: 9, sum(y) { return this.x + this.dyn + y; } }; return o.sum(1);"],
  ["063. object spread", "const a = { x: 1, y: 2 }; const b = { ...a, y: 20, z: 30 }; return [a.y, b.x, b.y, b.z];"],
  ["064. array literal & spread", "const a = [1, 2]; const b = [0, ...a, 3, ...a]; return b;"],
  ["065. array destructuring with defaults & rest", "const [a, , b = 99, ...rest] = [10, 20, undefined, 40, 50]; return { a, b, rest };"],
  ["066. object destructuring with rename & default", "const { x, y: renamed, z = 7 } = { x: 1, y: 2 }; return { x, renamed, z };"],
  ["067. Object.keys / values / entries", "const o = { a: 1, b: 2 }; return { k: Object.keys(o), v: Object.values(o), e: Object.entries(o) };"],
  ["068. Object.assign & Object.create prototype chain", "const proto = { base: 100 }; const child = Object.create(proto); Object.assign(child, { own: 23 }); return [child.base, child.own, Object.hasOwn(child, 'own'), Object.hasOwn(child, 'base')];"],
  ["069. Object.is edge cases", "return [Object.is(NaN, NaN), Object.is(0, -0), Object.is(-0, -0), Object.is(42, 42)];"],
  ["070. Object.freeze throws TypeError on write in strict mode", "const o = Object.freeze({ a: 1 }); let caught = false; try { o.a = 2; } catch (e) { caught = e.name === 'TypeError'; } return [Object.isFrozen(o), o.a, caught];"],
  ["071. Array push/pop/shift/unshift/reverse", "const a = [1, 2]; a.push(3, 4); const p = a.pop(); const s = a.shift(); a.unshift(9); a.reverse(); return { a, p, s };"],
  ["072. Array slice/concat/join/indexOf/includes", "const a = [10, 20, 30, 40]; return { sl: a.slice(1, -1), cc: a.concat([50], 60), j: a.join('-'), io: a.indexOf(30), inc: a.includes(20), no: a.includes(99) };"],
  ["073. Array map / filter / reduce", "const xs = [1, 2, 3, 4, 5, 6]; return xs.filter(x => x % 2 === 0).map(x => x * x).reduce((a, b) => a + b, 0);"],
  ["074. Array find / some / every / forEach", "const xs = [2, 4, 6, 8]; let sum = 0; xs.forEach(x => { sum += x; }); return [xs.find(x => x > 5), xs.some(x => x === 6), xs.every(x => x % 2 === 0), xs.every(x => x < 7), sum];"],
  ["075. Array.isArray", "return [Array.isArray([]), Array.isArray({}), Array.isArray('a'), Array.isArray(null)];"],

  // --- 7. Strings, Math, Number, JSON Built-ins (12) ---
  ["076. String indexing & length & charAt & charCodeAt", 'const s = "Hello"; return [s.length, s[1], s.charAt(4), s.charCodeAt(0)];'],
  ["077. String slice & substring", 'const s = "abcdef"; return [s.slice(1, 4), s.slice(-3), s.substring(4, 1)];'],
  ["078. String indexOf / includes / startsWith / endsWith", 'const s = "exocomp-runtime"; return [s.indexOf("comp"), s.includes("run"), s.startsWith("exo"), s.endsWith("time"), s.startsWith("no")];'],
  ["079. String split / trim / case / repeat", 'return ["  Hi There  ".trim().toLowerCase(), "abc".toUpperCase(), "a,b,c".split(","), "ha".repeat(3)];'],
  ["080. Math basic functions", "return [Math.abs(-7), Math.floor(3.9), Math.ceil(3.1), Math.round(3.5), Math.trunc(-3.9), Math.sqrt(81), Math.pow(3, 4)];"],
  ["081. Math min / max / sign / imul / clz32", "return [Math.min(5, -2, 9), Math.max(5, -2, 9), Math.sign(-42), Math.sign(0), Math.imul(0xffffffff, 5), Math.clz32(1)];"],
  ["082. Number static methods & globals", 'return [Number.isNaN(NaN), Number.isNaN("NaN"), isNaN("abc"), Number.isFinite(42), Number.isFinite(Infinity), Number.isInteger(4.0), Number.isInteger(4.5)];'],
  ["083. parseInt / parseFloat / Number / String / Boolean", 'return [parseInt("42px", 10), parseInt("0xff"), parseInt("1010", 2), parseFloat("3.25xyz"), Number("  17  "), String(123), Boolean(0), Boolean("ok")];'],
  ["084. JSON.stringify primitives & structures", 'return JSON.stringify({ a: 1, b: [true, null, "hi"], skip: undefined });'],
  ["085. JSON.parse roundtrip", 'const obj = JSON.parse(\'{"name":"exocomp","nums":[1,2,3],"ok":true,"nil":null}\'); return [obj.name, obj.nums[2], obj.ok, obj.nil];'],
  ["086. JSON.parse syntax error caught", 'try { JSON.parse("{bad"); return "no"; } catch (e) { return e.name; }'],
  ["087. Shape IC stress test across 20 objects", "const arr = []; for (let i = 0; i < 20; i++) { const o = { x: i, y: i * 2 }; arr.push(o.x + o.y); } return arr[19];"],

  // --- 8. Exceptions: try / catch / finally / throw (10) ---
  ["088. basic try/catch", "try { throw 'boom'; } catch (e) { return 'caught:' + e; }"],
  ["089. try/catch/finally normal flow", "let log = ''; try { log += 't'; } catch (e) { log += 'c'; } finally { log += 'f'; } return log;"],
  ["090. try/catch/finally with throw", "let log = ''; try { log += 't'; throw 42; log += 'x'; } catch (e) { log += 'c' + e; } finally { log += 'f'; } return log;"],
  ["091. finally runs before return inside try", "let log = ''; function f() { try { log += 't'; return 7; } finally { log += 'f'; } } const r = f(); return [r, log];"],
  ["092. return inside finally overrides try return", "function f() { try { return 1; } finally { return 2; } } return f();"],
  ["093. exception unwinds across call frames", "function c() { throw new TypeError('bad'); } function b() { return c(); } function a() { try { return b(); } catch (e) { return e.name + ':' + e.message; } } return a();"],
  ["094. catch without binding", "try { throw 1; } catch { return 'ok'; }"],
  ["095. const reassignment throws TypeError", "try { const x = 1; x = 2; return 'fail'; } catch (e) { return e.name; }"],
  ["096. reading property of null throws TypeError", "try { const x = null; return x.foo; } catch (e) { return e.name; }"],
  ["097. undeclared variable throws ReferenceError", "try { return totallyMissingVar; } catch (e) { return e.name; }"],

  // --- 9. Native TypeScript Features & Classes (11) ---
  ["098. TS type annotations, interfaces, type aliases", "interface User { id: number; name: string; } type Score = number | string; const u: User = { id: 7, name: 'Ada' }; const s: Score = u.id * 6; return `${u.name}:${s}`;"],
  ["099. TS generics & as/satisfies/non-null", "function id<T>(x: T): T { return x; } const a = id<number>(21) as number; const b = (a * 2)! satisfies number; return b;"],
  ["100. TS numeric & string enums", 'enum Status { Pending, Active = 5, Done } enum Dir { Up = "UP", Down = "DOWN" } return [Status.Pending, Status.Active, Status.Done, Dir.Up, Dir.Down];'],
  ["101. TS const enum", "const enum Flags { A = 1, B = 2, C = 4 } return Flags.A | Flags.C;"],
  ["102. TS class with constructor parameter properties", "class Point { constructor(public readonly x: number, private y: number) {} distSq(): number { return this.x * this.x + this.y * this.y; } } const p = new Point(3, 4); return [p.x, p.distSq(), p instanceof Point];"],
  ["103. TS class with field initializers & methods", "class Counter { count: number = 10; inc(n: number): number { this.count += n; return this.count; } } const c = new Counter(); c.inc(5); return c.inc(7);"],
  ["104. TS class inheritance with extends", "class Animal { constructor(public name: string) {} speak(): string { return this.name; } } class Dog extends Animal { bark(): string { return this.name + '!'; } } const d = new Dog('Rex'); return [d.speak(), d.bark(), d instanceof Dog, d instanceof Animal];"],
  ["105. constructor function + new + instanceof", "function Vec(x, y) { this.x = x; this.y = y; } Vec.prototype.sum = function() { return this.x + this.y; }; const v = new Vec(11, 31); return [v.sum(), v instanceof Vec];"],
  ["106. TS typed reduce + object transform (Code Mode script)", "interface Item { name: string; price: number; qty: number } const items: Item[] = [{ name: 'a', price: 10, qty: 2 }, { name: 'b', price: 5, qty: 4 }, { name: 'c', price: 3, qty: 0 }]; const active = items.filter((i: Item): boolean => i.qty > 0); const total: number = active.reduce((acc: number, i: Item): number => acc + i.price * i.qty, 0); return { count: active.length, total, names: active.map((i: Item) => i.name) };"],
  ["107. array HOF exception propagates cleanly into catch", "try { [1, 2, 3].map(x => { if (x === 2) throw new RangeError('two'); return x; }); return 'no'; } catch (e) { return e.name + ':' + e.message; }"],
  ["108. matrix multiply nested loops + closures", "const mat = [[1, 2], [3, 4]]; const res = []; for (let i = 0; i < 2; i++) { const row = []; for (let j = 0; j < 2; j++) { let s = 0; for (let k = 0; k < 2; k++) s += mat[i][k] * mat[k][j]; row.push(s); } res.push(row); } return res;"],
];

test(`4-way differential suite (${FOUR_WAY_CASES.length} JS/TS programs: Safe WASM == Fast WASM == LLVM Native == Node.js V8)`, async () => {
  assert.ok(FOUR_WAY_CASES.length >= 100, "Must have at least 100 4-way differential tests");
  for (const [label, code] of FOUR_WAY_CASES) {
    await runner.assert4WayEqual(code, { label });
  }
});

// ============================================================================
// Security, Sandboxing, Resource Limits, & Bytecode Verifier Tests
// ============================================================================
test("Security invariants: zero-eval, frozen ROM, fuel cap, call-depth cap, OOM cap (3-engine)", async () => {
  // 1. Forbidden constructs rejected at compile time across all 3 engines
  const forbidden = [
    ["eval", "return eval('1+1');"],
    ["new Function", "const f = new Function('return 1'); return f();"],
    ["Function()", "return Function('return 1')();"],
    ["with", "const o = { a: 1 }; with (o) { return a; }"],
    ["__proto__ dot assign", "const o = {}; o.__proto__ = null;"],
    ["__proto__ literal", "const o = { __proto__: null }; return o;"],
    ["arguments.callee", "function f() { return arguments.callee; } return f();"],
    ["dynamic import", "return import('fs');"],
  ];
  for (const [name, src] of forbidden) {
    const { safe, fast, native } = await runner.eval3Engines(src);
    assert.equal(safe.status, "rejected", `[${name}] Safe WASM must reject`);
    assert.equal(fast.status, "rejected", `[${name}] Fast WASM must reject`);
    assert.equal(native.status, "rejected", `[${name}] Native must reject`);
    assert.equal(fast.kind, "ForbiddenConstruct", `[${name}] Expected ForbiddenConstruct`);
  }

  // 2. Runtime computed __proto__ mutation throws TypeError
  const compProto = await runner.eval3Engines('const o = {}; const k = "__proto__"; try { o[k] = null; return "fail"; } catch (e) { return e.name; }');
  assert.equal(compProto.fast.value, "TypeError");
  assert.equal(compProto.safe.value, "TypeError");
  assert.equal(compProto.native.value, "TypeError");

  // 3. Frozen ROM Object.prototype mutation throws TypeError (SPEC 3.3.2)
  const romMut = await runner.eval3Engines('try { Object.prototype.polluted = 1; return "fail"; } catch (e) { return e.name; }');
  assert.equal(romMut.fast.value, "TypeError");
  assert.equal(romMut.safe.value, "TypeError");
  assert.equal(romMut.native.value, "TypeError");

  // 4. Deterministic OutOfFuel termination on infinite loop (SPEC 6.2)
  const oof = await runner.eval3Engines("while (true) {}", 500);
  assert.equal(oof.safe.status, "faulted");
  assert.equal(oof.fast.status, "faulted");
  assert.equal(oof.native.status, "faulted");
  assert.equal(oof.fast.kind, "OutOfFuel");
  assert.equal(oof.safe.fuelUsed, oof.fast.fuelUsed);
  assert.equal(oof.native.fuelUsed, oof.fast.fuelUsed);

  // 5. Call-stack depth cap throws catchable RangeError (SPEC 6.3)
  const stackOv = await runner.eval3Engines("function f() { return f(); } try { f(); } catch (e) { return e.name; }");
  assert.equal(stackOv.safe.value, "RangeError");
  assert.equal(stackOv.fast.value, "RangeError");
  assert.equal(stackOv.native.value, "RangeError");

  // 6. Hard maxMemoryBytes OOM enforcement (SPEC 3.2.3)
  const oom = await runner.eval3Engines("const a = []; for (let i = 0; i < 10000; i++) { a.push({ x: i, y: i, z: i }); } return a.length;", 500_000, 16_384);
  assert.equal(oom.safe.status, "faulted");
  assert.equal(oom.fast.status, "faulted");
  assert.equal(oom.native.status, "faulted");
  assert.equal(oom.fast.kind, "OutOfMemory");
});

test("Mandatory Static Bytecode Verifier rejects invalid opcodes, out-of-bounds regs, jumps, and consts (3-engine)", () => {
  const driver = `
use ./bytecode

// Helper to test crafted invalid modules directly against bytecode.verify()
fn mkSingle(word: int, numRegs: int, constCnt: int): bytecode.VerifyResult {
  code = u32[1]; code[0] = word
  lines = u32[1]; lines[0] = 1
  cHi = u32[constCnt]; cLo = u32[constCnt]
  fOff = u32[1]; fOff[0] = 0
  fLen = u32[1]; fLen[0] = 1
  fRegs = u32[1]; fRegs[0] = numRegs
  fPar = u32[1]; fPar[0] = 0
  fArr = u8[1]; fRest = u8[1]; fRSlot = u32[1]
  fUOff = u32[1]; fUCnt = u32[1]; fEOff = u32[1]; fELen = u32[1]
  m = bytecode.BytecodeModule.make(
    code, lines, cHi, cLo, fOff, fLen, fRegs, fPar, fArr, fRest, fRSlot,
    fUOff, fUCnt, fEOff, fELen, u8[0], u32[0], u32[0], u32[0], u32[0], u32[0],
    2, 0, "", 0, 0
  )
  return bytecode.verify(m, 24)
}

vOk = mkSingle(bytecode.encABC(bytecode.OP_RETURN, 0, 0, 0), 2, 0)
vBadOp = mkSingle(bytecode.encABC(200, 0, 0, 0), 2, 0)
vBadReg = mkSingle(bytecode.encABC(bytecode.OP_MOV, 5, 0, 0), 2, 0)
vBadJmp = mkSingle(bytecode.encAsBx(bytecode.OP_JMP, 0, 50), 2, 0)
vBadConst = mkSingle(bytecode.encABx(bytecode.OP_LOAD_CONST, 0, 99), 2, 1)
vBadIc = mkSingle(bytecode.encABC(bytecode.OP_GET_PROP_IC, 0, 0, 10), 2, 0)
vBadCallRange = mkSingle(bytecode.encABC(bytecode.OP_CALL, 1, 5, 0), 3, 0)

return {
  okValid: vOk.ok,
  badOpRej: !vBadOp.ok,
  badRegRej: !vBadReg.ok,
  badJmpRej: !vBadJmp.ok,
  badConstRej: !vBadConst.ok,
  badIcRej: !vBadIc.ok,
  badCallRej: !vBadCallRange.ok,
}
`;
  assertVerin3EnginesEqual(
    driver,
    {
      okValid: true,
      badOpRej: true,
      badRegRej: true,
      badJmpRej: true,
      badConstRej: true,
      badIcRej: true,
      badCallRej: true,
    },
    { baseDir: resolve("src") },
  );
});

test("Compiler & Security Audit: WASM br_table, LLVM switch i32, zero ambient OS caps, and ASAN/UBSAN clean", async () => {
  // 1. Verify WASM code section contains br_table (opcode 0x0e) on both Safe & Fast WASM
  const hasBrTable = (wasm: Uint8Array): boolean => {
    let pos = 8;
    const readUleb = (): number => {
      let res = 0, shift = 0;
      while (pos < wasm.length) {
        const b = wasm[pos++]!;
        res |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      return res;
    };
    while (pos < wasm.length) {
      const id = wasm[pos++]!;
      const len = readUleb();
      const end = pos + len;
      if (id === 10) {
        for (let i = pos; i < end; i++) if (wasm[i] === 0x0e) return true;
      }
      pos = end;
    }
    return false;
  };
  assert.ok(hasBrTable(runner.safeWasm), "Safe WASM must emit br_table for VM/lexer dispatch");
  assert.ok(hasBrTable(runner.fastWasm), "Fast WASM must emit br_table for VM/lexer dispatch");

  // 2. Verify LLVM IR uses native switch i32 for VM dispatch
  assert.match(runner.llvmIr, /switch i32 /, "LLVM IR must emit native switch i32 jump tables");

  // 3. Verify zero ambient capabilities in checked manifest
  assert.deepEqual([...runner.checked.manifest.capabilities], [], "Exocomp MUST require zero ambient capabilities");

  // 4. Verify ASAN + UBSAN clean native build + nm -u symbol audit (no socket/open/execve/system)
  if (llvmToolchain.available) {
    const dir = mkdtempSync(join(tmpdir(), "exocomp-asan-"));
    try {
      // 4a. Default-deny shared library symbol audit (nm -u)
      const soPath = join(dir, "libexocomp.so");
      buildNativeBinary(runner.checked, {
        mode: "fast",
        kind: "shared",
        outPath: soPath,
        profile: "dev",
        allowCapabilities: [],
      });
      const nmOut = execFileSync("nm", ["-u", soPath], { encoding: "utf8" });
      for (const forbiddenSym of ["system", "popen", "execve", "fork", "socket", "connect", "unlink"]) {
        assert.ok(
          !new RegExp(`\\b${forbiddenSym}\\b`).test(nmOut),
          `Default-deny libexocomp.so must NOT import forbidden OS symbol '${forbiddenSym}'`,
        );
      }

      // 4b. ASAN + UBSAN execution of a representative complex JS/TS workload
      const asanRunner = new ExocompDiffRunner(resolve("src/exocomp.verin"), {
        asan: true,
        profile: "dev",
      });
      try {
        const res = await asanRunner.eval3Engines(
          "interface Item { v: number } class Box { constructor(public x: number) {} add(y: number) { return this.x + y; } } const xs: Item[] = [1, 2, 3, 4, 5].map(v => ({ v })); const b = new Box(xs.reduce((a, i) => a + i.v, 0)); try { throw new TypeError('ok'); } catch (e) { return [b.add(10), e.name]; }",
        );
        assert.deepEqual(res.native.value, [25, "TypeError"]);
      } finally {
        asanRunner.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
