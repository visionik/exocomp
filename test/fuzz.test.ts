import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { ExocompDiffRunner } from "./diff-harness.ts";

let runner: ExocompDiffRunner;

before(() => {
  runner = new ExocompDiffRunner(resolve("src/exocomp.verin"), { profile: "dev" });
});

after(() => {
  runner?.close();
});

// Deterministic xorshift32 PRNG so fuzz failures are 100% reproducible across runs
class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed | 0 || 1;
  }
  nextU32(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x;
    return x >>> 0;
  }
  int(lo: number, hi: number): number {
    return lo + (this.nextU32() % (hi - lo + 1));
  }
  pick<T>(arr: readonly T[]): T {
    return arr[this.nextU32() % arr.length];
  }
  chance(pct: number): boolean {
    return this.int(0, 99) < pct;
  }
}

const BIN_OPS = ["+", "-", "*", "&", "|", "^"] as const;
const SHIFT_OPS = ["<<", ">>", ">>>"] as const;
const CMP_OPS = ["<", "<=", ">", ">=", "===", "!=="] as const;

function genNumExpr(rng: Rng, vars: string[], depth: number): string {
  if (depth <= 0 || rng.chance(30)) {
    if (vars.length > 0 && rng.chance(60)) return rng.pick(vars);
    const edge = rng.pick([-1000, -7, -1, 0, 1, 2, 3, 7, 15, 42, 255, 1024]);
    return rng.chance(40) ? String(edge) : String(rng.int(-50, 100));
  }
  const kind = rng.int(0, 6);
  if (kind === 0) {
    const op = rng.pick(BIN_OPS);
    const l = genNumExpr(rng, vars, depth - 1);
    const r = genNumExpr(rng, vars, depth - 1);
    // Keep intermediate values bounded in i32 range to avoid float precision drift from huge products
    return `((${l} ${op} ${r}) | 0)`;
  }
  if (kind === 1) {
    const op = rng.pick(SHIFT_OPS);
    const l = genNumExpr(rng, vars, depth - 1);
    const sh = rng.int(0, 7);
    return `((${l} ${op} ${sh}) | 0)`;
  }
  if (kind === 2) {
    // Non-zero modulo
    const l = genNumExpr(rng, vars, depth - 1);
    const d = rng.pick([3, 5, 7, 11, 13, 17, 31]);
    return `((${l}) % ${d})`;
  }
  if (kind === 3) {
    // Ternary with numeric comparison
    const c = `${genNumExpr(rng, vars, depth - 1)} ${rng.pick(CMP_OPS)} ${genNumExpr(rng, vars, depth - 1)}`;
    const t = genNumExpr(rng, vars, depth - 1);
    const e = genNumExpr(rng, vars, depth - 1);
    return `((${c}) ? (${t}) : (${e}))`;
  }
  if (kind === 4) {
    return `(~(${genNumExpr(rng, vars, depth - 1)}))`;
  }
  if (kind === 5) {
    return `(-(${genNumExpr(rng, vars, depth - 1)}))`;
  }
  // Short-circuit && / ||
  const a = genNumExpr(rng, vars, depth - 1);
  const b = genNumExpr(rng, vars, depth - 1);
  return rng.chance(50) ? `((${a}) || (${b}))` : `((${a}) && (${b}))`;
}

function genProgram(seed: number): string {
  const rng = new Rng(seed * 2654435761 + 17);
  const family = seed % 6;

  if (family === 0) {
    // Family 0: Pure arithmetic / bitwise / ternary / short-circuit with TS annotations
    const a0 = rng.int(-30, 50);
    const b0 = rng.int(-30, 50);
    const c0 = rng.int(1, 25);
    const vars = ["a", "b", "c"];
    const e1 = genNumExpr(rng, vars, 3);
    const e2 = genNumExpr(rng, vars, 3);
    const e3 = genNumExpr(rng, vars, 2);
    return `
      let a: number = ${a0};
      let b: number = ${b0};
      let c: number = ${c0};
      a = ${e1};
      b = ${e2};
      c = ${e3};
      return [a, b, c, (a ^ b) + c];
    `;
  }

  if (family === 1) {
    // Family 1: Bounded loops (for + while) with break/continue & compound ops
    const limit = rng.int(5, 25);
    const skipMod = rng.pick([2, 3, 4, 5]);
    const stopAt = rng.int(limit - 3, limit + 4);
    const op = rng.pick(["+=", "-=", "^="]);
    const bodyExpr = genNumExpr(rng, ["acc", "i"], 2);
    return `
      let acc: number = ${rng.int(0, 10)};
      for (let i: number = 0; i < ${limit}; i++) {
        if (i % ${skipMod} === 0) continue;
        acc ${op} (${bodyExpr});
        if (i >= ${stopAt}) break;
      }
      let w: number = ${rng.int(3, 12)};
      let acc2: number = 0;
      while (w > 0) {
        acc2 = ((acc2 + w * ${rng.int(2, 7)}) | 0);
        w--;
      }
      return [acc, acc2];
    `;
  }

  if (family === 2) {
    // Family 2: Closures, arrow functions, per-iteration let capture, bounded recursion
    const k = rng.int(2, 6);
    const base = rng.int(1, 15);
    const expr = genNumExpr(rng, ["x", "base"], 2);
    return `
      const base: number = ${base};
      const fns: Array<(x: number) => number> = [];
      for (let i: number = 0; i < ${k}; i++) {
        const delta: number = i * ${rng.int(2, 5)};
        fns.push((x: number): number => ((${expr}) + delta) | 0);
      }
      function rec(n: number): number {
        if (n <= 0) return ${rng.int(1, 5)};
        return ((n * ${rng.int(2, 4)} + rec(n - 1)) | 0);
      }
      let total: number = rec(${rng.int(3, 8)});
      for (let j: number = 0; j < fns.length; j++) {
        total = (total + fns[j](j + ${rng.int(1, 4)})) | 0;
      }
      return total;
    `;
  }

  if (family === 3) {
    // Family 3: Objects, arrays, spread, destructuring, HOFs (map/filter/reduce)
    const len = rng.int(4, 10);
    const nums = Array.from({ length: len }, () => rng.int(-20, 40));
    const mul = rng.int(2, 5);
    const thresh = rng.int(-5, 20);
    const k1 = rng.pick(["alpha", "beta", "gamma"]);
    const k2 = rng.pick(["delta", "eps", "zeta"]);
    return `
      interface Rec { ${k1}: number; ${k2}: number; }
      const arr: number[] = [${nums.join(", ")}];
      const mapped = arr.map((x: number) => (x * ${mul}) | 0);
      const filtered = mapped.filter((x: number) => x > ${thresh});
      const sum = filtered.reduce((acc: number, x: number) => (acc + x) | 0, 0);
      const obj: Rec = { ${k1}: sum, ${k2}: filtered.length };
      const merged = { ...obj, extra: arr[0] + arr[arr.length - 1] };
      const { ${k1}: v1, extra } = merged;
      return [v1, merged.${k2}, extra, Object.keys(merged).join(",")];
    `;
  }

  if (family === 4) {
    // Family 4: try/catch/finally, strings, Map/Set, template literals
    const willThrow = rng.chance(60);
    const n = rng.int(1, 20);
    const tag = rng.pick(["foo", "bar", "baz", "qux"]);
    return `
      let log: string[] = [];
      let out: number = ${n};
      try {
        log.push("try");
        if (${willThrow}) {
          throw "${tag}:" + String(${n * 3});
        }
        out += 10;
      } catch (e) {
        log.push("catch:" + String(e));
        out -= 5;
      } finally {
        log.push("fin");
        out = (out * 2) | 0;
      }
      const m = new Map();
      m.set("${tag}", out);
      m.set("len", log.length);
      const s = new Set([1, 2, ${rng.int(1, 4)}, 2]);
      return \`\${log.join("|")}=\${m.get("${tag}")}:\${s.size}\`;
    `;
  }

  // Family 5: Proxy traps (get/set/has) + class inheritance + super
  const scale = rng.int(2, 9);
  const initVal = rng.int(1, 20);
  const addVal = rng.int(1, 15);
  return `
    class Base {
      v: number;
      constructor(v: number) { this.v = v; }
      calc(x: number): number { return (this.v + x) | 0; }
    }
    class Sub extends Base {
      m: number;
      constructor(v: number, m: number) { super(v); this.m = m; }
      calc(x: number): number { return (super.calc(x) * this.m) | 0; }
    }
    const inst = new Sub(${initVal}, ${scale});
    const target: any = { a: inst.calc(${addVal}), b: ${rng.int(1, 10)} };
    const p = new Proxy(target, {
      get(t: any, k: string) {
        if (k === "sum") return t.a + t.b;
        return t[k];
      },
      set(t: any, k: string, v: any) {
        t[k] = typeof v === "number" ? (v + 1) | 0 : v;
        return true;
      },
      has(t: any, k: string) {
        return k === "sum" || (k in t);
      }
    });
    p.b = ${rng.int(5, 25)};
    return [p.a, p.b, p.sum, "sum" in p, "missing" in p];
  `;
}

test("Phase 5 Differential AST Fuzzer: 210 seeded JS/TS programs achieve 100% 4-way parity (Safe == Fast == Native == V8)", async () => {
  const TOTAL = 210;
  let passed = 0;
  for (let seed = 1; seed <= TOTAL; seed++) {
    const code = genProgram(seed);
    await runner.assert4WayEqual(code, { label: `fuzz-#${String(seed).padStart(3, "0")}-fam${seed % 6}`, fuel: 200_000 });
    passed++;
  }
  assert.equal(passed, TOTAL);
  console.log(`  [Phase 5 Diff Fuzzer] ${passed}/${TOTAL} seeded programs matched 100% across Safe == Fast == Native == V8!`);
});
