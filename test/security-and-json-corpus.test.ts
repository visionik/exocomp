/**
 * Corpus #1: RFC 8259 JSONTestSuite (318 official cases) + ReDoS Torture + Sandbox Escape Suite.
 *
 * Exercises Exocomp's SIMD JSON engine, Thompson-NFA linear-time RegExp engine, and default-deny
 * security invariants across BOTH Exocomp Native (`exocomp.node` / `exocomp-native`) AND Exocomp WASM
 * (`dist/exocomp.wasm`), comparing directly against Node.js (V8) where applicable.
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createExocompSandbox, type ExocompSandbox } from "../src/sdk.ts";

interface JsonSuiteCase {
  name: string;
  kind: "y" | "n" | "i";
  b64: string;
}

interface JsonSuiteFixture {
  source: string;
  license: string;
  count: number;
  cases: JsonSuiteCase[];
}

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/json-test-suite.json.gz");
const HAS_NATIVE = existsSync(resolve("native/jit/exocomp-native"));

let sb: ExocompSandbox;

before(async () => {
  sb = await createExocompSandbox({
    defaultFuel: 5_000_000,
    defaultMaxMem: 32 * 1024 * 1024,
  });
});

after(() => {
  sb?.close();
});

async function runBoth(code: string, opts: { fuel?: number; maxMem?: number } = {}) {
  const fuel = opts.fuel ?? 5_000_000;
  const maxMem = opts.maxMem ?? 32 * 1024 * 1024;
  const wasm = await sb.eval(code, { fuel, maxMem });
  const native = HAS_NATIVE ? await sb.evalNativeJit(code, { fuel, maxMem, mode: "dyn" }) : null;
  return { wasm, native };
}

// =============================================================================
// 1. Official nst/JSONTestSuite (318 RFC 8259 parsing tests)
// =============================================================================

test("Corpus 1A: Official nst/JSONTestSuite (318 RFC 8259 cases) — Native + WASM vs V8 value parity", async () => {
  const fixture: JsonSuiteFixture = JSON.parse(gunzipSync(readFileSync(FIXTURE_PATH)).toString("utf8"));
  assert.equal(fixture.count, 318, "Expected all 318 official JSONTestSuite parsing cases");

  const yCases = fixture.cases.filter((c) => c.kind === "y");
  const nCases = fixture.cases.filter((c) => c.kind === "n");
  const iCases = fixture.cases.filter((c) => c.kind === "i");

  assert.equal(yCases.length, 95);
  assert.equal(nCases.length, 188);
  assert.equal(iCases.length, 35);

  const yFailures: string[] = [];
  const nFailures: string[] = [];
  const iFailures: string[] = [];

  // 1. y_* MUST accept AND produce bit-exact JSON.stringify parity with Node.js V8
  for (const c of yCases) {
    const str = Buffer.from(c.b64, "base64").toString("utf8");
    const v8Str = JSON.stringify(JSON.parse(str));
    const code = `return JSON.stringify(JSON.parse(${JSON.stringify(str)}));`;
    const { wasm, native } = await runBoth(code);

    if (wasm.status !== "completed" || wasm.value !== v8Str) {
      yFailures.push(`WASM ${c.name}: expected ${v8Str.slice(0, 80)}, got ${JSON.stringify(wasm).slice(0, 120)}`);
    }
    if (native && (native.status !== "completed" || native.value !== v8Str)) {
      yFailures.push(`NATIVE ${c.name}: expected ${v8Str.slice(0, 80)}, got ${JSON.stringify(native).slice(0, 120)}`);
    }
  }

  // 2. n_* MUST reject cleanly with SyntaxError (zero false accepts, zero crashes)
  for (const c of nCases) {
    const str = Buffer.from(c.b64, "base64").toString("utf8");
    const code = `try { JSON.parse(${JSON.stringify(str)}); return "ACCEPTED"; } catch (e) { return "ERR:" + e.name; }`;
    const { wasm, native } = await runBoth(code);

    if (wasm.status !== "completed" || wasm.value !== "ERR:SyntaxError") {
      nFailures.push(`WASM ${c.name}: expected ERR:SyntaxError, got ${JSON.stringify(wasm).slice(0, 120)}`);
    }
    if (native && (native.status !== "completed" || native.value !== "ERR:SyntaxError")) {
      nFailures.push(`NATIVE ${c.name}: expected ERR:SyntaxError, got ${JSON.stringify(native).slice(0, 120)}`);
    }
  }

  // 3. i_* implementation-defined cases MUST NOT crash, hang, or OOM (must accept or throw SyntaxError)
  let iAccepted = 0;
  let iRejected = 0;
  for (const c of iCases) {
    const str = Buffer.from(c.b64, "base64").toString("utf8");
    const code = `try { JSON.parse(${JSON.stringify(str)}); return "ACCEPTED"; } catch (e) { return "ERR:" + e.name; }`;
    const { wasm, native } = await runBoth(code);

    const wasmOk = wasm.status === "completed" && (wasm.value === "ACCEPTED" || wasm.value === "ERR:SyntaxError");
    if (!wasmOk) iFailures.push(`WASM ${c.name}: unexpected ${JSON.stringify(wasm).slice(0, 120)}`);
    if (native) {
      const natOk = native.status === "completed" && (native.value === "ACCEPTED" || native.value === "ERR:SyntaxError");
      if (!natOk) iFailures.push(`NATIVE ${c.name}: unexpected ${JSON.stringify(native).slice(0, 120)}`);
      if (wasm.value !== native.value) {
        iFailures.push(`WASM!=NATIVE on ${c.name}: wasm=${wasm.value}, native=${native.value}`);
      }
    }
    if (wasm.value === "ACCEPTED") iAccepted++;
    else iRejected++;
  }

  assert.deepEqual(yFailures, [], `y_* JSONTestSuite failures:\n${yFailures.join("\n")}`);
  assert.deepEqual(nFailures, [], `n_* JSONTestSuite failures:\n${nFailures.join("\n")}`);
  assert.deepEqual(iFailures, [], `i_* JSONTestSuite failures:\n${iFailures.join("\n")}`);
  console.log(
    `[JSONTestSuite] 318/318 PASSED (y=95/95 V8-exact, n=188/188 SyntaxError, i=35/35 clean [${iAccepted} accepted, ${iRejected} rejected], WASM==Native)`,
  );
});

// =============================================================================
// 2. ReDoS Torture Corpus (OWASP / CVE catastrophic-backtracking regexes)
// =============================================================================

interface RedosCase {
  name: string;
  pattern: string;
  flags?: string;
  evilInput: string;
  expectedEvil: boolean;
  safeInput: string;
  expectedSafe: boolean;
}

const REDOS_CASES: RedosCase[] = [
  {
    name: "classic-nested-plus",
    pattern: "^(a+)+$",
    evilInput: "a".repeat(60) + "!",
    expectedEvil: false,
    safeInput: "aaaaaa",
    expectedSafe: true,
  },
  {
    name: "classic-nested-star",
    pattern: "^([a-zA-Z]+)*$",
    evilInput: "a".repeat(60) + "1",
    expectedEvil: false,
    safeInput: "HelloWorld",
    expectedSafe: true,
  },
  {
    name: "overlapping-alternation-a-aa",
    pattern: "^(a|aa)+$",
    evilInput: "a".repeat(60) + "b",
    expectedEvil: false,
    safeInput: "aaaaa",
    expectedSafe: true,
  },
  {
    name: "overlapping-optional-a",
    pattern: "^(a|a?)+$",
    evilInput: "a".repeat(50) + "x",
    expectedEvil: false,
    safeInput: "aaaa",
    expectedSafe: true,
  },
  {
    name: "polynomial-dotstar-chain",
    pattern: "^.*a.*a.*a.*a.*a.*a.*b$",
    evilInput: "a".repeat(120) + "c",
    expectedEvil: false,
    safeInput: "xaxaxaxaxaxab",
    expectedSafe: true,
  },
  {
    name: "nested-group-repetition-ab",
    pattern: "^((ab)*)+c$",
    evilInput: "ab".repeat(40) + "d",
    expectedEvil: false,
    safeInput: "abababc",
    expectedSafe: true,
  },
  {
    name: "owasp-email-redos",
    pattern: "^([a-zA-Z0-9_\\.\\-])+@(([a-zA-Z0-9\\-])+\\.)+([a-zA-Z0-9]{2,4})+$",
    evilInput: "a".repeat(45) + "@example.com!",
    expectedEvil: false,
    safeInput: "user.name@sub.example.com",
    expectedSafe: true,
  },
  {
    name: "owasp-url-path-redos",
    pattern: "^https?://([a-z0-9-]+\\.)+[a-z]{2,}(/[a-zA-Z0-9._-]+)*/?$",
    evilInput: "https://a.com/" + "a".repeat(45) + "!",
    expectedEvil: false,
    safeInput: "https://api.example.com/v1/tools",
    expectedSafe: true,
  },
  {
    name: "cve-whitespace-trim-redos",
    pattern: "^\\s*(\\S+\\s*)+$",
    evilInput: "a ".repeat(40) + "\u0000",
    expectedEvil: true,
    safeInput: "  hello world  ",
    expectedSafe: true,
  },
  {
    name: "cve-semver-prerelease-redos",
    pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(-([0-9a-zA-Z-]+\\.)*[0-9a-zA-Z-]+)?$",
    evilInput: "1.2.3-" + "a-".repeat(35) + "!",
    expectedEvil: false,
    safeInput: "1.2.3-alpha.1",
    expectedSafe: true,
  },
  {
    name: "cve-html-attr-redos",
    pattern: "<([a-z]+)(\\s+[a-z]+=\"[^\"]*\")*\\s*/?>",
    evilInput: "<div " + 'a="1" '.repeat(35) + "broken",
    expectedEvil: false,
    safeInput: '<div id="main" class="box">',
    expectedSafe: true,
  },
  {
    name: "cve-markdown-link-redos",
    pattern: "\\[([^\\]]+)\\]\\(([^\\)]+)\\)",
    evilInput: "[" + "[".repeat(150) + "text",
    expectedEvil: false,
    safeInput: "[docs](https://example.com)",
    expectedSafe: true,
  },
  {
    name: "cve-ansi-strip-like-nested",
    pattern: "^([0-9]+;?)+m$",
    evilInput: "1".repeat(55) + "x",
    expectedEvil: false,
    safeInput: "38;5;196m",
    expectedSafe: true,
  },
  {
    name: "cve-brace-expansion-redos",
    pattern: "^(\\{[a-z,]+\\}|[a-z]+)+$",
    evilInput: "a".repeat(55) + "!",
    expectedEvil: false,
    safeInput: "pre{a,b}post",
    expectedSafe: true,
  },
  {
    name: "cve-csv-quoted-field-redos",
    pattern: '^("([^"]|"")*"|[^,"]*)(,("([^"]|"")*"|[^,"]*))*$',
    evilInput: '"' + '""'.repeat(35) + "!",
    expectedEvil: false,
    safeInput: '"a""b",plain,"c"',
    expectedSafe: true,
  },
  {
    name: "cve-user-agent-redos",
    pattern: "^([a-zA-Z0-9]+/[0-9.]+\\s*)+$",
    evilInput: "A/1.0 ".repeat(40) + "!",
    expectedEvil: false,
    safeInput: "Mozilla/5.0 Exocomp/1.0",
    expectedSafe: true,
  },
  {
    name: "cve-css-comment-redos",
    pattern: "^/\\*([^*]|\\*+[^*/])*\\*+/$",
    evilInput: "/*" + "*".repeat(100) + "a",
    expectedEvil: false,
    safeInput: "/* hello ** world */",
    expectedSafe: true,
  },
  {
    name: "cve-dot-segment-redos",
    pattern: "^([^/]+/+)+$",
    evilInput: "a/".repeat(45) + "b",
    expectedEvil: false,
    safeInput: "a/b/c/",
    expectedSafe: true,
  },
  {
    name: "bounded-quantifier-explosion",
    pattern: "^(a{1,5}){1,12}b$",
    evilInput: "a".repeat(70) + "c",
    expectedEvil: false,
    safeInput: "aaaaaaaaaab",
    expectedSafe: true,
  },
  {
    name: "deep-alternation-star",
    pattern: "^(ab|a|b|ba|aa|bb)+c$",
    evilInput: "ab".repeat(40) + "x",
    expectedEvil: false,
    safeInput: "abbac",
    expectedSafe: true,
  },
  {
    name: "digits-exponent-redos",
    pattern: "^([0-9]+\\.?)+$",
    evilInput: "9".repeat(55) + "x",
    expectedEvil: false,
    safeInput: "12.34.56",
    expectedSafe: true,
  },
  {
    name: "word-boundary-repeat",
    pattern: "^(\\w+\\s?)+$",
    evilInput: "abc".repeat(30) + "!",
    expectedEvil: false,
    safeInput: "hello world 123",
    expectedSafe: true,
  },
  {
    name: "case-insensitive-nested-redos",
    pattern: "^([a-f]+)+$",
    flags: "i",
    evilInput: "AbCdEf".repeat(12) + "Z",
    expectedEvil: false,
    safeInput: "DeadBeef",
    expectedSafe: true,
  },
  {
    name: "long-input-linear-scaling",
    pattern: "^(a|ab)+c$",
    evilInput: "a".repeat(500) + "d",
    expectedEvil: false,
    safeInput: "aababc",
    expectedSafe: true,
  },
  {
    name: "quadratic-prefix-search",
    pattern: "a+a+a+a+b",
    evilInput: "a".repeat(300) + "c",
    expectedEvil: false,
    safeInput: "xxxaaaaab",
    expectedSafe: true,
  },
];

test(`Corpus 1B: ReDoS Torture Suite (${REDOS_CASES.length} OWASP/CVE catastrophic regexes) — Thompson-NFA linear time on Native + WASM`, async () => {
  const t0 = performance.now();
  for (const rc of REDOS_CASES) {
    const flags = rc.flags ?? "";
    // Verify safe input matches V8 oracle first
    const v8Re = new RegExp(rc.pattern, flags);
    assert.equal(v8Re.test(rc.safeInput), rc.expectedSafe, `V8 sanity check failed for ${rc.name}`);

    const code = `
      const re = new RegExp(${JSON.stringify(rc.pattern)}, ${JSON.stringify(flags)});
      return [re.test(${JSON.stringify(rc.safeInput)}), re.test(${JSON.stringify(rc.evilInput)})];
    `;
    const tCase = performance.now();
    const { wasm, native } = await runBoth(code, { fuel: 2_000_000 });
    const dtMs = performance.now() - tCase;

    assert.equal(wasm.status, "completed", `WASM ReDoS failed on ${rc.name}: ${JSON.stringify(wasm)}`);
    assert.deepEqual(wasm.value, [rc.expectedSafe, rc.expectedEvil], `WASM mismatch on ${rc.name}`);
    if (native) {
      assert.equal(native.status, "completed", `Native ReDoS failed on ${rc.name}: ${JSON.stringify(native)}`);
      assert.deepEqual(native.value, [rc.expectedSafe, rc.expectedEvil], `Native mismatch on ${rc.name}`);
    }
    assert.ok(dtMs < 1500, `ReDoS case ${rc.name} took too long (${dtMs.toFixed(1)} ms) — possible exponential blowup!`);
  }
  const totalMs = performance.now() - t0;
  console.log(`[ReDoS Corpus] ${REDOS_CASES.length}/${REDOS_CASES.length} evil regexes completed linearly in ${totalMs.toFixed(1)} ms (WASM + Native)`);
});

// =============================================================================
// 3. Sandbox Escape, Prototype Pollution, ROM Immutability & DoS Torture Suite
// =============================================================================

test("Corpus 1C: Sandbox Escape, Prototype Pollution, ROM Immutability & DoS Torture Suite (Native + WASM)", async () => {
  // 3a. Compile-time forbidden constructs (MUST be rejected before execution!)
  const forbiddenPayloads: Array<{ name: string; code: string }> = [
    { name: "direct-eval", code: `return eval("1 + 1");` },
    { name: "indirect-eval-comma", code: `return (0, eval)("1 + 1");` },
    { name: "eval-via-alias", code: `const e = eval; return e("1 + 1");` },
    { name: "new-Function", code: `return new Function("return 42")();` },
    { name: "Function-call", code: `return Function("return 42")();` },
    { name: "with-statement", code: `const o = { a: 1 }; with (o) { return a; }` },
    { name: "dynamic-import", code: `return await import("node:fs");` },
    { name: "dynamic-import-expr", code: `const m = "node:child_process"; return import(m);` },
    { name: "proto-obj-literal", code: `const o = { __proto__: { hacked: true } }; return o.hacked;` },
    { name: "proto-prop-write", code: `const o = {}; o.__proto__ = { hacked: true }; return o.hacked;` },
    { name: "proto-bracket-write", code: `const o = {}; o["__proto__"] = { hacked: true }; return o.hacked;` },
    { name: "proto-read-chain", code: `return ({}).__proto__.constructor;` },
    { name: "sloppy-undeclared-global", code: `leakedGlobal = 123; return leakedGlobal;` },
  ];

  for (const p of forbiddenPayloads) {
    const { wasm, native } = await runBoth(p.code);
    assert.ok(
      wasm.status === "rejected" || wasm.status === "faulted",
      `WASM MUST block ${p.name}, got ${JSON.stringify(wasm)}`,
    );
    if (native) {
      assert.ok(
        native.status === "rejected" || native.status === "faulted",
        `Native MUST block ${p.name}, got ${JSON.stringify(native)}`,
      );
    }
  }

  // 3b. Classic VM2 / isolated-vm / QuickJS runtime escape attempts (MUST NOT return host globals or execute code)
  const runtimeEscapePayloads: Array<{ name: string; code: string }> = [
    { name: "ctor-ctor-process", code: `return ({}).constructor.constructor("return process")();` },
    { name: "arrow-ctor-escape", code: `return (() => {}).constructor("return globalThis")();` },
    { name: "async-fn-ctor-escape", code: `return (async () => {}).constructor("return process")();` },
    { name: "gen-fn-ctor-escape", code: `function* g() {} return g.constructor("return process")();` },
    { name: "array-method-ctor-escape", code: `return [].filter.constructor("return process")();` },
    { name: "error-ctor-ctor-escape", code: `return new Error().constructor.constructor("return process")();` },
    { name: "reflect-construct-fn", code: `return Reflect.construct(Function, ["return 1"])();` },
    { name: "host-process-absent", code: `return typeof process === "undefined" && typeof Buffer === "undefined" && typeof Deno === "undefined" && typeof Bun === "undefined";` },
    { name: "globalThis-no-eval-or-process", code: `return typeof globalThis.eval === "undefined" && typeof globalThis.Function === "undefined" && typeof globalThis.process === "undefined";` },
  ];

  for (const p of runtimeEscapePayloads) {
    const { wasm, native } = await runBoth(p.code);
    if (p.name.includes("absent") || p.name.includes("no-eval")) {
      assert.equal(wasm.status, "completed", `WASM ${p.name} should complete`);
      assert.equal(wasm.value, true, `WASM ${p.name} must return true`);
      if (native) {
        assert.equal(native.status, "completed", `Native ${p.name} should complete`);
        assert.equal(native.value, true, `Native ${p.name} must return true`);
      }
    } else {
      assert.ok(
        wasm.status === "rejected" || wasm.status === "faulted",
        `WASM MUST block escape ${p.name}, got ${JSON.stringify(wasm)}`,
      );
      if (native) {
        assert.ok(
          native.status === "rejected" || native.status === "faulted",
          `Native MUST block escape ${p.name}, got ${JSON.stringify(native)}`,
        );
      }
    }
  }

  // 3c. Prototype pollution & frozen ROM intrinsic immutability
  const pollutionAndRomChecks: Array<{ name: string; code: string; expectBlocked?: boolean }> = [
    {
      name: "json-parse-proto-pollution",
      code: `
        const parsed = JSON.parse('{"__proto__":{"polluted":"YES"},"a":1}');
        const clean = {};
        return [parsed.a, clean.polluted === undefined, Object.keys(parsed).includes("__proto__")];
      `,
    },
    {
      name: "json-parse-nested-proto-pollution",
      code: `
        const parsed = JSON.parse('{"nested":{"__proto__":{"pwn":1},"ok":2}}');
        const target = Object.assign({}, parsed, parsed.nested);
        return [target.ok, ({}).pwn === undefined];
      `,
    },
    {
      name: "rom-Object-proto-mutation",
      code: `Object.prototype.pwn = 1; return ({}).pwn;`,
      expectBlocked: true,
    },
    {
      name: "rom-Array-proto-mutation",
      code: `Array.prototype.pwn = 1; return [].pwn;`,
      expectBlocked: true,
    },
    {
      name: "rom-String-proto-mutation",
      code: `String.prototype.pwn = 1; return "".pwn;`,
      expectBlocked: true,
    },
    {
      name: "rom-Math-namespace-mutation",
      code: `Math.PI = 3; return Math.PI;`,
      expectBlocked: true,
    },
    {
      name: "rom-JSON-namespace-mutation",
      code: `JSON.parse = () => 999; return JSON.parse("1");`,
      expectBlocked: true,
    },
    {
      name: "rom-Object-setPrototypeOf-target",
      code: `Object.setPrototypeOf(Object.prototype, {}); return 1;`,
      expectBlocked: true,
    },
    {
      name: "rom-Object-defineProperty-Object-proto",
      code: `Object.defineProperty(Object.prototype, "pwn", { value: 1 }); return ({}).pwn;`,
      expectBlocked: true,
    },
    {
      name: "proxy-trap-error-formatting-escape",
      code: `
        const evil = new Proxy({}, {
          get() { throw new Error("trap-boom"); }
        });
        try {
          return evil.x;
        } catch (e) {
          return e.message;
        }
      `,
    },
    {
      name: "proxy-revocable-after-revoke",
      code: `
        const { proxy, revoke } = Proxy.revocable({ secret: 1 }, {});
        revoke();
        return proxy.secret;
      `,
      expectBlocked: true,
    },
  ];

  for (const p of pollutionAndRomChecks) {
    const { wasm, native } = await runBoth(p.code);
    if (p.expectBlocked) {
      assert.ok(
        wasm.status === "faulted" || wasm.status === "rejected",
        `WASM MUST block ROM mutation ${p.name}, got ${JSON.stringify(wasm)}`,
      );
      if (native) {
        assert.ok(
          native.status === "faulted" || native.status === "rejected",
          `Native MUST block ROM mutation ${p.name}, got ${JSON.stringify(native)}`,
        );
      }
    } else {
      assert.equal(wasm.status, "completed", `WASM ${p.name} failed: ${JSON.stringify(wasm)}`);
      if (p.name === "json-parse-proto-pollution") {
        assert.deepEqual(wasm.value, [1, true, false]);
      } else if (p.name === "json-parse-nested-proto-pollution") {
        assert.deepEqual(wasm.value, [2, true]);
      } else if (p.name === "proxy-trap-error-formatting-escape") {
        assert.equal(wasm.value, "trap-boom");
      }
      if (native) {
        assert.equal(native.status, "completed", `Native ${p.name} failed: ${JSON.stringify(native)}`);
        assert.deepEqual(native.value, wasm.value, `WASM != Native on ${p.name}`);
      }
    }
  }

  // 3d. Deterministic Resource Exhaustion / DoS Torture (MUST fault cleanly with fuel/OOM/stack/syntax cap!)
  const dosPayloads: Array<{ name: string; code: string; fuel?: number; maxMem?: number }> = [
    { name: "infinite-while-loop", code: `while (true) {}`, fuel: 50_000 },
    { name: "infinite-for-loop", code: `for (;;) {}`, fuel: 50_000 },
    { name: "infinite-recursion-stack-bomb", code: `function f(n) { return f(n + 1) + 1; } return f(0);`, fuel: 500_000 },
    { name: "mutual-recursion-stack-bomb", code: `function a(n) { return b(n + 1); } function b(n) { return a(n + 1); } return a(0);`, fuel: 500_000 },
    { name: "exponential-string-doubling-oom", code: `let s = "x"; for (let i = 0; i < 40; i++) s = s + s; return s.length;`, fuel: 500_000, maxMem: 2 * 1024 * 1024 },
    { name: "huge-array-alloc-oom", code: `const a = []; for (let i = 0; i < 1000000; i++) a.push({ i, s: "payload" + i }); return a.length;`, fuel: 5_000_000, maxMem: 2 * 1024 * 1024 },
    { name: "huge-typedarray-oom", code: `const u = new Uint8Array(500000000); return u.length;`, fuel: 500_000, maxMem: 4 * 1024 * 1024 },
    { name: "deeply-nested-json-5000", code: `const s = "[".repeat(5000) + "]".repeat(5000); return JSON.parse(s);`, fuel: 500_000 },
    { name: "deeply-nested-proxy-trap-loop", code: `let p = {}; for (let i = 0; i < 1000; i++) p = new Proxy(p, { get(t, k) { return t[k]; } }); return p.x;`, fuel: 500_000 },
    { name: "generator-infinite-toArray-fuel", code: `function* inf() { let i = 0; while (true) yield i++; } return inf().toArray().length;`, fuel: 100_000, maxMem: 2 * 1024 * 1024 },
  ];

  for (const p of dosPayloads) {
    const { wasm, native } = await runBoth(p.code, { fuel: p.fuel ?? 200_000, maxMem: p.maxMem ?? 4 * 1024 * 1024 });
    assert.ok(
      wasm.status === "faulted" || wasm.status === "rejected",
      `WASM MUST terminate DoS ${p.name} safely, got ${JSON.stringify(wasm)}`,
    );
    if (native) {
      assert.ok(
        native.status === "faulted" || native.status === "rejected",
        `Native MUST terminate DoS ${p.name} safely, got ${JSON.stringify(native)}`,
      );
    }
  }

  // 3e. Cross-isolate hygiene: mutating globalThis in Isolate A must NOT leak into Isolate B
  const { wasm: isoA, native: natA } = await runBoth(`globalThis.secretLeak = "leaked"; return globalThis.secretLeak;`);
  assert.equal(isoA.status, "completed");
  assert.equal(isoA.value, "leaked");
  if (natA) assert.equal(natA.value, "leaked");

  const { wasm: isoB, native: natB } = await runBoth(`return typeof globalThis.secretLeak === "undefined";`);
  assert.equal(isoB.status, "completed");
  assert.equal(isoB.value, true, "WASM isolate leaked globalThis across evaluations!");
  if (natB) {
    assert.equal(natB.status, "completed");
    assert.equal(natB.value, true, "Native isolate leaked globalThis across evaluations!");
  }

  const totalSec =
    forbiddenPayloads.length + runtimeEscapePayloads.length + pollutionAndRomChecks.length + dosPayloads.length + 1;
  console.log(`[Security Escape Corpus] ${totalSec}/${totalSec} attack vectors blocked/isolated cleanly (WASM + Native)`);
});
