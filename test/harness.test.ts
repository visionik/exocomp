import test from "node:test";
import assert from "node:assert/strict";
import { assertVerin3EnginesEqual, runNodeOracle } from "./diff-harness.ts";

test("diff-harness: 4-way oracle & lossless 3-engine NaN-boxed (hi, lo) JSVal halves", () => {
  // Verify Node (V8) oracle works on strict JS and TypeScript
  assert.deepEqual(runNodeOracle("const x: number = 21; return x * 2;"), {
    status: "completed",
    value: 42,
  });
  assert.deepEqual(
    runNodeOracle("interface P { x: number } const p: P = { x: 7 }; return p.x + 1;"),
    { status: "completed", value: 8 },
  );
  assert.deepEqual(runNodeOracle("return undefined;"), {
    status: "completed",
    value: { __exo: "undefined" },
  });
  assert.deepEqual(runNodeOracle("return NaN;"), {
    status: "completed",
    value: { __exo: "NaN" },
  });

  // Verify 3-engine (Safe WASM == Fast WASM == LLVM Native) bit-exactness of (hi: u32[], lo: u32[]) NaN-boxing
  const src = `
struct RegFile {
  hi: u32[]
  lo: u32[]
}

rf = RegFile { hi: u32[6], lo: u32[6] }
// 0: undefined (0xfff80000, 0)
rf.hi[0] = 4294443008
rf.lo[0] = 0
// 1: Smi(-42) -> 0xfff90000, 0xffffffd6 (4294967254)
rf.hi[1] = 4294508544
rf.lo[1] = 4294967254
// 2: ROM string handle #7 -> 0xfffa0000, 0x80000007 (2147483655)
rf.hi[2] = 4294574080
rf.lo[2] = 2147483655
// 3: IEEE-754 pi
pi = 3.141592653589793
rf.hi[3] = f64.bitsHi(pi)
rf.lo[3] = f64.bitsLo(pi)
// 4: IEEE-754 -0.0 (0x80000000_00000000)
nz = -0.0
rf.hi[4] = f64.bitsHi(nz)
rf.lo[4] = f64.bitsLo(nz)
// 5: Canonical NaN (0x7ff80000_00000000)
rf.hi[5] = 2146959360
rf.lo[5] = 0

piBack = f64.fromHalves(rf.lo[3], rf.hi[3])
nanBack = f64.fromHalves(rf.lo[5], rf.hi[5])

return {
  t0: rf.hi[0].shr.u(16),
  p0: rf.lo[0],
  t1: rf.hi[1].shr.u(16),
  smi1: rf.lo[1] >= 2147483648 ? rf.lo[1] - 4294967296 : rf.lo[1],
  t2: rf.hi[2].shr.u(16),
  rom2: rf.lo[2] >= 2147483648,
  idx2: rf.lo[2].and(2147483647),
  isNum3: rf.hi[3] < 4294443008,
  piExact: piBack == pi && f64.bitsHi(piBack) == rf.hi[3] && f64.bitsLo(piBack) == rf.lo[3],
  nzHi: rf.hi[4],
  isNum5: rf.hi[5] < 4294443008,
  isNan5: nanBack != nanBack,
}
`;
  assertVerin3EnginesEqual(src, {
    t0: 0xfff8,
    p0: 0,
    t1: 0xfff9,
    smi1: -42,
    t2: 0xfffa,
    rom2: true,
    idx2: 7,
    isNum3: true,
    piExact: true,
    nzHi: 0x80000000,
    isNum5: true,
    isNan5: true,
  });
});
