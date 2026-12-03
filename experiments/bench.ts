import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  createCollector,
  createWelford,
  evaluateStatistics,
  openLocalStore,
  pairedTTest,
  pushWelford,
  summarizeWelford,
} from "@deft/accretive";

function summarizeSamples(xs: number[]) {
  const w = createWelford();
  for (const x of xs) pushWelford(w, x);
  return summarizeWelford(w);
}
import { ExocompDiffRunner, runNodeOracle } from "../test/diff-harness.ts";
import { ECONOMICS, getExocompFactors } from "./accretive.ts";

export interface BenchWorkload {
  id: string;
  src: string;
  fuel?: number;
}

// Generate a realistic ~180-line TypeScript source to stress the lexer, parser, scope, and IR compiler
function buildLargeTsWorkload(): string {
  const lines: string[] = [
    "// Realistic multi-interface TypeScript module for lexer/parser/compiler throughput",
    "interface RecordItem { id: number; name: string; score: number; active: boolean; }",
    "type Summary = { count: number; total: number; avg: number; top: string };",
    "enum Bucket { Low = 0, Mid = 1, High = 2 }",
    "function classify(score: number): Bucket {",
    "  if (score >= 80) return Bucket.High;",
    "  if (score >= 40) return Bucket.Mid;",
    "  return Bucket.Low;",
    "}",
    "const rows: RecordItem[] = [",
  ];
  for (let i = 0; i < 60; i++) {
    lines.push(
      `  { id: ${i}, name: "item_${i}_payload_alpha", score: ${(i * 17 + 13) % 100}, active: ${i % 3 !== 0} }, // row ${i}`,
    );
  }
  lines.push(
    "];",
    "let highCount = 0; let total = 0; let activeCount = 0;",
    "for (let i = 0; i < rows.length; i++) {",
    "  const r = rows[i];",
    "  if (!r.active) continue;",
    "  activeCount += 1;",
    "  total += r.score;",
    "  if (classify(r.score) === Bucket.High) highCount += 1;",
    "}",
    "return { activeCount, highCount, total };",
  );
  return lines.join("\n");
}

export const WORKLOADS: BenchWorkload[] = [
  {
    id: "arithLoop",
    fuel: 200000,
    src: `
      let acc: number = 0;
      for (let i: number = 1; i <= 4000; i++) {
        acc = (acc + ((i * 3) ^ (i >> 1))) | 0;
      }
      return acc;
    `,
  },
  {
    id: "fibRec",
    fuel: 300000,
    src: `
      function fib(n: number): number {
        if (n <= 1) return n;
        return fib(n - 1) + fib(n - 2);
      }
      return fib(16);
    `,
  },
  {
    id: "polyShapes",
    fuel: 300000,
    src: `
      function readX(o: any): number { return o.x + o.y; }
      const objs = [
        { x: 1, y: 2 },
        { y: 3, x: 4 },
        { a: 0, x: 5, y: 6 },
        { a: 0, b: 1, x: 7, y: 8 },
      ];
      let s = 0;
      for (let i = 0; i < 400; i++) {
        const o = objs[i & 3];
        s += readX(o);
      }
      return s;
    `,
  },
  {
    id: "lexerHeavy",
    fuel: 300000,
    src: buildLargeTsWorkload(),
  },
  {
    id: "regexNfa",
    fuel: 300000,
    src: `
      const re = /([a-z]+)=([0-9]+)/g;
      const text = "alpha=10 beta=25 gamma=42 delta=99 eps=7 zeta=123";
      const matches = text.match(re);
      const replaced = text.replace(/([a-z]+)=([0-9]+)/g, "$1:$2");
      const redos = /^(a+)+b$/.test("aaaaaaaaaaaaaaaaaac");
      return { count: matches ? matches.length : 0, len: replaced.length, redos };
    `,
  },
  {
    id: "typedArraySum",
    fuel: 300000,
    src: `
      const enc = new TextEncoder();
      const dec = new TextDecoder();
      const raw = enc.encode("Exocomp binary codec payload 0123456789ABCDEF!");
      const ab = new ArrayBuffer(256);
      const u8 = new Uint8Array(ab);
      const dv = new DataView(ab);
      for (let i = 0; i < 64; i++) {
        dv.setUint32(i * 4, (i * 2654435761) >>> 0, true);
      }
      let checksum = 0;
      for (let i = 0; i < 256; i++) {
        checksum = (checksum + u8[i]) & 0xffff;
      }
      return { decoded: dec.decode(raw).length, checksum };
    `,
  },
  {
    id: "mapSetJson",
    fuel: 300000,
    src: `
      const m = new Map<string, number>();
      const s = new Set<number>();
      for (let i = 0; i < 80; i++) {
        m.set("k" + i, i * i);
        s.add(i % 25);
      }
      let sum = 0;
      for (const [k, v] of m) { sum += v + k.length; }
      const arr = [9, 3, 7, 1, 8, 2, 6, 4, 5, 0].sort((a, b) => a - b);
      const mapped = arr.filter(x => x % 2 === 0).map(x => x * 3);
      const roundtrip = JSON.parse(JSON.stringify({ sum, sz: s.size, mapped }));
      return roundtrip.sum + roundtrip.sz + roundtrip.mapped.length;
    `,
  },
  {
    id: "proxyTraps",
    fuel: 300000,
    src: `
      let reads = 0;
      const target: any = { a: 10, b: 20, c: 30 };
      const p = new Proxy(target, {
        get(t, k) { reads += 1; return Reflect.get(t, k); },
        set(t, k, v) { return Reflect.set(t, k, v); },
      });
      let sum = 0;
      for (let i = 0; i < 150; i++) {
        p.a = i;
        sum += p.a + p.b + p.c;
      }
      return { reads, sum };
    `,
  },
];

export interface ArmMeasurement {
  arm: string;
  timestamp: string;
  factors: Record<string, string | number | boolean>;
  iters: number;
  engine: string;
  compileMs: number;
  artifactBytes: number;
  parityPassRate: number;
  reps: Array<{
    rep: number;
    benchMs: number;
    fastBenchMs: number;
    nativeBenchMs: number;
    p95EvalUs: number;
    perWorkloadUs: Record<string, number>;
  }>;
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return sorted[idx]!;
}

export async function runArmBenchmark(
  arm: string,
  iters = 15,
  engine: "fast" | "native" | "both" = "both",
  profile: "dev" | "fast" | "release" = "dev",
): Promise<ArmMeasurement> {
  const tCompile0 = performance.now();
  const runner = new ExocompDiffRunner(resolve(process.cwd(), "src/exocomp.verin"), { noCache: true, profile });
  const compileMs = performance.now() - tCompile0;
  const artifactBytes = runner.fastWasm.length;

  try {
    // 1. Verify 100% 4-way parity against Node.js V8 oracle before timing!
    let passed = 0;
    for (const w of WORKLOADS) {
      const oracle = runNodeOracle(w.src);
      const { safe, fast, native } = await runner.eval3Engines(w.src, w.fuel ?? 200000);
      const okSafe = safe.status === oracle.status && JSON.stringify(safe.value) === JSON.stringify(oracle.value);
      const okFast = fast.status === oracle.status && JSON.stringify(fast.value) === JSON.stringify(oracle.value);
      const okNat = native.status === oracle.status && JSON.stringify(native.value) === JSON.stringify(oracle.value);
      if (okSafe && okFast && okNat) passed += 1;
      else {
        console.error(`[PARITY FAIL] workload=${w.id}`, { oracle, safe, fast, native });
      }
    }
    const parityPassRate = (passed / WORKLOADS.length) * 100;

    // 2. Discarded warmup reps (3x to complete V8 TurboFan WASM tier-up & native cache warmup)
    for (let wu = 0; wu < 3; wu++) {
      for (const w of WORKLOADS) {
        if (engine !== "native") runner.evalFast(w.src, w.fuel ?? 200000);
        if (engine !== "fast") await runner.evalNative(w.src, w.fuel ?? 200000);
      }
    }

    // 3. Fixed-n measured repetitions
    const reps: ArmMeasurement["reps"] = [];
    for (let rep = 0; rep < iters; rep++) {
      const evalUsList: number[] = [];
      const perWorkloadUs: Record<string, number> = {};
      let fastBenchMs = 0;
      let nativeBenchMs = 0;

      for (const w of WORKLOADS) {
        let wUs = 0;
        if (engine !== "native") {
          const t0 = performance.now();
          runner.evalFast(w.src, w.fuel ?? 200000);
          const dtMs = performance.now() - t0;
          fastBenchMs += dtMs;
          evalUsList.push(dtMs * 1000);
          wUs += dtMs * 1000;
        }
        if (engine !== "fast") {
          const t0 = performance.now();
          await runner.evalNative(w.src, w.fuel ?? 200000);
          const dtMs = performance.now() - t0;
          nativeBenchMs += dtMs;
          evalUsList.push(dtMs * 1000);
          wUs += dtMs * 1000;
        }
        perWorkloadUs[w.id] = Number(wUs.toFixed(1));
      }

      const benchMs = engine === "fast" ? fastBenchMs : engine === "native" ? nativeBenchMs : fastBenchMs + nativeBenchMs;
      reps.push({
        rep,
        benchMs,
        fastBenchMs,
        nativeBenchMs,
        p95EvalUs: p95(evalUsList),
        perWorkloadUs,
      });
    }

    return {
      arm,
      timestamp: new Date().toISOString(),
      factors: getExocompFactors({ engine }),
      iters,
      engine,
      compileMs,
      artifactBytes,
      parityPassRate,
      reps,
    };
  } finally {
    runner.close();
  }
}

async function compareArms(basePath: string, treatPath: string, betName: string) {
  const base: ArmMeasurement = JSON.parse(readFileSync(basePath, "utf8"));
  const treat: ArmMeasurement = JSON.parse(readFileSync(treatPath, "utf8"));

  const n = Math.min(base.reps.length, treat.reps.length);
  const baseCol = createCollector();
  const treatCol = createCollector();

  const benchPairs: Array<{ baseline: number; treatment: number }> = [];
  const fastPairs: Array<{ baseline: number; treatment: number }> = [];
  const nativePairs: Array<{ baseline: number; treatment: number }> = [];
  const p95Pairs: Array<{ baseline: number; treatment: number }> = [];

  for (let i = 0; i < n; i++) {
    const b = base.reps[i]!;
    const t = treat.reps[i]!;
    benchPairs.push({ baseline: b.benchMs, treatment: t.benchMs });
    fastPairs.push({ baseline: b.fastBenchMs, treatment: t.fastBenchMs });
    nativePairs.push({ baseline: b.nativeBenchMs, treatment: t.nativeBenchMs });
    p95Pairs.push({ baseline: b.p95EvalUs, treatment: t.p95EvalUs });

    baseCol.meter("benchMs", b.benchMs);
    baseCol.meter("p95EvalUs", b.p95EvalUs);
    baseCol.meter("compileMs", base.compileMs);
    baseCol.meter("parityPassRate", base.parityPassRate);
    baseCol.meter("artifactBytes", base.artifactBytes);

    treatCol.meter("benchMs", t.benchMs);
    treatCol.meter("p95EvalUs", t.p95EvalUs);
    treatCol.meter("compileMs", treat.compileMs);
    treatCol.meter("parityPassRate", treat.parityPassRate);
    treatCol.meter("artifactBytes", treat.artifactBytes);
  }

  const verdict = evaluateStatistics(ECONOMICS, baseCol.toStatSnapshot(), treatCol.toStatSnapshot());
  const pairedBench = pairedTTest(benchPairs);
  const pairedFast = pairedTTest(fastPairs);
  const pairedNative = pairedTTest(nativePairs);
  const pairedP95 = pairedTTest(p95Pairs);

  // Persist into SQLite WAL AccretiveStore
  const storePath = resolve(process.cwd(), ".accretive/eval.db");
  mkdirSync(dirname(storePath), { recursive: true });
  const store = await openLocalStore(storePath);
  try {
    for (let i = 0; i < n; i++) {
      await store.append({
        kind: "run",
        runId: `${betName}-base-${i}-${Date.now()}`,
        timestamp: base.timestamp,
        arm: "baseline",
        bet: betName,
        factors: base.factors,
        metrics: {
          benchMs: base.reps[i]!.benchMs,
          p95EvalUs: base.reps[i]!.p95EvalUs,
          compileMs: base.compileMs,
          parityPassRate: base.parityPassRate,
          artifactBytes: base.artifactBytes,
        },
      } as any);
      await store.append({
        kind: "run",
        runId: `${betName}-treat-${i}-${Date.now()}`,
        timestamp: treat.timestamp,
        arm: "treatment",
        bet: betName,
        factors: treat.factors,
        metrics: {
          benchMs: treat.reps[i]!.benchMs,
          p95EvalUs: treat.reps[i]!.p95EvalUs,
          compileMs: treat.compileMs,
          parityPassRate: treat.parityPassRate,
          artifactBytes: treat.artifactBytes,
        },
      } as any);
    }
  } finally {
    await store.close();
  }

  const bMean = summarizeSamples(base.reps.map((r) => r.benchMs)).mean;
  const tMean = summarizeSamples(treat.reps.map((r) => r.benchMs)).mean;
  const fPct = pairedFast.pctDelta != null ? `${pairedFast.pctDelta.toFixed(1)}%` : "n/a";
  const nPct = pairedNative.pctDelta != null ? `${pairedNative.pctDelta.toFixed(1)}%` : "n/a";
  const cPct = base.compileMs > 0 ? `${(((treat.compileMs - base.compileMs) / base.compileMs) * 100).toFixed(1)}%` : "n/a";

  console.log(
    JSON.stringify(
      {
        bet: betName,
        outcome: verdict.outcome,
        n,
        parity: { baseline: base.parityPassRate, treatment: treat.parityPassRate },
        benchMs: {
          baselineMean: Number(bMean.toFixed(2)),
          treatmentMean: Number(tMean.toFixed(2)),
          pairedPctDelta: pairedBench.pctDelta != null ? Number(pairedBench.pctDelta.toFixed(2)) : null,
          pValue: Number(pairedBench.pValue.toFixed(6)),
          ci95: pairedBench.ci95,
          significant: pairedBench.significant,
        },
        fastWasmDelta: fPct,
        nativeDelta: nPct,
        p95UsDelta: pairedP95.pctDelta != null ? `${pairedP95.pctDelta.toFixed(1)}%` : "n/a",
        compileMs: {
          baseline: Number(base.compileMs.toFixed(0)),
          treatment: Number(treat.compileMs.toFixed(0)),
          delta: cPct,
        },
        summary: verdict.summary,
        evidenceLine: `paired n=${n} (warmup=1): benchMs ${bMean.toFixed(1)}->${tMean.toFixed(1)}ms (${pairedBench.pctDelta != null ? pairedBench.pctDelta.toFixed(1) : "0"}%, p=${pairedBench.pValue.toFixed(4)}; Fast WASM ${fPct}, Native ${nPct}), compileMs ${base.compileMs.toFixed(0)}->${treat.compileMs.toFixed(0)}ms (${cPct}), parity ${treat.parityPassRate.toFixed(0)}%.`,
      },
      null,
      2,
    ),
  );
}

async function runInterleavedWasmAb(baseWasmPath: string, treatWasmPath: string, iters: number, betName: string) {
  const { createWasmRtMachine } = await import("/home/visionik/projects/statescript/dist/wasm-rt.js");
  const baseInst = await createWasmRtMachine(readFileSync(resolve(baseWasmPath)));
  const treatInst = await createWasmRtMachine(readFileSync(resolve(treatWasmPath)));

  // Warmup both engines equally (3x)
  for (let wu = 0; wu < 3; wu++) {
    for (const w of WORKLOADS) {
      baseInst.view("evalJs", w.src, w.fuel ?? 200000, 4 * 1024 * 1024);
      treatInst.view("evalJs", w.src, w.fuel ?? 200000, 4 * 1024 * 1024);
    }
  }

  const runOne = (inst: any): number => {
    let totalMs = 0;
    for (const w of WORKLOADS) {
      const t0 = performance.now();
      inst.view("evalJs", w.src, w.fuel ?? 200000, 4 * 1024 * 1024);
      totalMs += performance.now() - t0;
    }
    return totalMs;
  };

  // Counterbalanced ABBA interleaved reps to cancel host CPU drift!
  const pairs: Array<{ baseline: number; treatment: number }> = [];
  for (let rep = 0; rep < iters; rep++) {
    if (rep % 2 === 0) {
      const b = runOne(baseInst);
      const t = runOne(treatInst);
      pairs.push({ baseline: b, treatment: t });
    } else {
      const t = runOne(treatInst);
      const b = runOne(baseInst);
      pairs.push({ baseline: b, treatment: t });
    }
  }

  const baseSum = summarizeSamples(pairs.map((p) => p.baseline));
  const treatSum = summarizeSamples(pairs.map((p) => p.treatment));
  const test = pairedTTest(pairs);
  console.log(
    JSON.stringify(
      {
        mode: "interleaved-abba-wasm",
        bet: betName,
        n: iters,
        baselineMs: Number(baseSum.mean.toFixed(3)),
        treatmentMs: Number(treatSum.mean.toFixed(3)),
        deltaMs: Number((treatSum.mean - baseSum.mean).toFixed(3)),
        deltaPct: test.pctDelta != null ? Number(test.pctDelta.toFixed(2)) : 0,
        pValue: Number(test.pValue.toFixed(6)),
        significant: test.significant,
        ci95: test.ci95,
      },
      null,
      2,
    ),
  );
}

// CLI entrypoint (only runs when executed directly, not when imported as a module)
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;
if (isMain) {
const args = process.argv.slice(2);
if (args[0] === "compare") {
  const basePath = args[1]!;
  const treatPath = args[2]!;
  const betIdx = args.indexOf("--bet");
  const betName = betIdx >= 0 ? args[betIdx + 1]! : "unnamed";
  await compareArms(basePath, treatPath, betName);
} else if (args[0] === "ab") {
  const baseWasm = args[1]!;
  const treatWasm = args[2]!;
  const iterIdx = args.indexOf("--iters");
  const iters = iterIdx >= 0 ? Number(args[iterIdx + 1]) : 15;
  const betIdx = args.indexOf("--bet");
  const betName = betIdx >= 0 ? args[betIdx + 1]! : "unnamed";
  await runInterleavedWasmAb(baseWasm, treatWasm, iters, betName);
} else {
  const armIdx = args.indexOf("--arm");
  const arm = armIdx >= 0 ? args[armIdx + 1]! : "baseline";
  const iterIdx = args.indexOf("--iters");
  const iters = iterIdx >= 0 ? Number(args[iterIdx + 1]) : 15;
  const engIdx = args.indexOf("--engine");
  const engine = (engIdx >= 0 ? args[engIdx + 1]! : "both") as "fast" | "native" | "both";
  const profIdx = args.indexOf("--profile");
  const profile = (profIdx >= 0 ? args[profIdx + 1]! : "dev") as "dev" | "fast" | "release";
  const saveIdx = args.indexOf("--save");
  const savePath = saveIdx >= 0 ? args[saveIdx + 1]! : undefined;

  const res = await runArmBenchmark(arm, iters, engine, profile);
  if (savePath) {
    mkdirSync(dirname(resolve(savePath)), { recursive: true });
    writeFileSync(savePath, JSON.stringify(res, null, 2), "utf8");
  }
  const benchSum = summarizeSamples(res.reps.map((r) => r.benchMs));
  const fastSum = summarizeSamples(res.reps.map((r) => r.fastBenchMs));
  const natSum = summarizeSamples(res.reps.map((r) => r.nativeBenchMs));
  console.log(
    JSON.stringify(
      {
        arm: res.arm,
        iters: res.iters,
        parityPassRate: res.parityPassRate,
        compileMs: Number(res.compileMs.toFixed(1)),
        benchMsMean: Number(benchSum.mean.toFixed(2)),
        fastWasmMsMean: Number(fastSum.mean.toFixed(2)),
        nativeMsMean: Number(natSum.mean.toFixed(2)),
        lastRepWorkloadsUs: res.reps[res.reps.length - 1]?.perWorkloadUs,
      },
      null,
      2,
    ),
  );
}
}
