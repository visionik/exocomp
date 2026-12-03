import test from "node:test";
import { resolve } from "node:path";
import { assertVerin3EnginesEqual } from "./diff-harness.ts";

const SRC_DIR = resolve("src");

test("src/shape.verin & src/arena.verin: Shapes, 1-slot IC, UTF-8 interner, frozen ROM, arrays, GC, and OOM cap (3-engine)", () => {
  const driver = `
use ./val
use ./shape
use ./arena

a = arena.Arena.new(65536)

// 1. UTF-8 string interning + ROM reuse
sUndef = a.internStr("undefined")
sLen = a.internStr("length")
sFoo1 = a.internStr("foo")
sFoo2 = a.internStr("foo")
sBar = a.internStr("bar")
sFooBar = a.strConcat(sFoo1, sBar)

// 2. Objects + Shape transitions + 1-slot IC + prototype chain
objProto = val.mkRomHandle(arena.ROM_OBJ_OBJECT_PROTO)
o1 = a.allocObj(objProto, shape.SHAPE_ROOT)
o2 = a.allocObj(objProto, shape.SHAPE_ROOT)
kX = a.internStr("x")
kY = a.internStr("y")
v10 = val.mkSmi(10)
v20 = val.mkSmi(20)
v99 = val.mkSmi(99)

icX = a.allocIcSlot(kX)
icY = a.allocIcSlot(kY)

rc1 = a.setPropIC(o1, icX, v10.hi, v10.lo)
rc2 = a.setPropIC(o1, icY, v20.hi, v20.lo)
// Second object transitions along the EXACT same shapes via IC!
rc3 = a.setPropIC(o2, icX, v99.hi, v99.lo)
rc4 = a.setPropIC(o2, icY, v10.hi, v10.lo)
sharedShape = a.objShape[o1] == a.objShape[o2] && a.objShape[o1] > shape.SHAPE_ROOT

g1 = a.getPropIC(o1, icX)
g2 = a.getPropIC(o2, icX)
g3 = a.getPropIC(o2, icY)

// Prototype inheritance: child inherits from o1
child = a.allocObj(o1, shape.SHAPE_ROOT)
childX = a.getObjPropByKey(child, kX)

// Frozen ROM immutability check (SPEC 3.3.2)
romWriteRc = a.setObjProp(objProto, kX, v10.hi, v10.lo)

// Object.freeze + delete
a.freezeObj(o2)
frozenWriteRc = a.setObjProp(o2, kX, v10.hi, v10.lo)
delRc = a.delObjProp(o1, kX)
o1HasXAfterDel = a.hasOwnProp(o1, kX)
o1YAfterDel = a.getObjPropByKey(o1, kY)

// 3. Dense Array slab
arr = a.allocArr(2)
for i in 0..8 {
  vi = val.mkSmi(i * 3)
  a.arrPush(arr, vi.hi, vi.lo)
}
arrLenBefore = a.arrLength(arr)
popped = a.arrPop(arr)
arrElem2 = a.getArrElem(arr, 2)

// 4. Mark-Sweep GC: allocate 5 unreachable objects, keep only o1 & arr
for i in 0..5 {
  junk = a.allocObj(objProto, shape.SHAPE_ROOT)
  a.setObjProp(junk, kX, v10.hi, v10.lo)
}
memBeforeGc = a.memBytes
a.gcResetMarks()
a.gcMarkRoot(val.HI_OBJ, o1)
a.gcMarkRoot(val.HI_ARR, arr)
a.gcDrainWorklist()
reclaimed = a.gcSweep()
memAfterGc = a.memBytes
// Allocate again: should reuse free list (objCount does not grow)
objCountBeforeReuse = a.objCount
reused = a.allocObj(objProto, shape.SHAPE_ROOT)
objCountAfterReuse = a.objCount

// 5. Hard maxMemoryBytes OOM enforcement
tiny = arena.Arena.new(128)
oomHit = false
for i in 0..20 {
  h = tiny.allocObj(objProto, shape.SHAPE_ROOT)
  if h == arena.NULL_HANDLE {
    oomHit = true
    break
  }
}

return {
  romReuseUndef: val.isRomHandle(sUndef) && val.handleIndex(sUndef) == arena.ROM_STR_UNDEFINED,
  romReuseLen: val.isRomHandle(sLen) && val.handleIndex(sLen) == arena.ROM_STR_LENGTH,
  internEq: sFoo1 == sFoo2 && !val.isRomHandle(sFoo1),
  concatStr: a.strToVerin(sFooBar),
  cmpLt: a.strCompare(sBar, sFoo1) < 0,
  sameShape: sharedShape,
  icsHit: rc1 == 0 && rc2 == 0 && rc3 == 0 && rc4 == 0,
  g1Val: val.decodeSmiLo(g1.lo),
  g2Val: val.decodeSmiLo(g2.lo),
  g3Val: val.decodeSmiLo(g3.lo),
  childXVal: val.decodeSmiLo(childX.lo),
  romWriteRc: romWriteRc,
  frozenWriteRc: frozenWriteRc,
  delOk: delRc == 0 && !o1HasXAfterDel && val.decodeSmiLo(o1YAfterDel.lo) == 20,
  arrLenBefore: arrLenBefore,
  poppedVal: val.decodeSmiLo(popped.lo),
  arrElem2Val: val.decodeSmiLo(arrElem2.lo),
  gcReclaimed: reclaimed >= 7, // o2 + child + 5 junk objects
  gcFreedMem: memAfterGc < memBeforeGc,
  gcReusedSlot: objCountBeforeReuse == objCountAfterReuse && reused != arena.NULL_HANDLE,
  oomOk: oomHit && tiny.oom,
}
`;

  assertVerin3EnginesEqual(
    driver,
    {
      romReuseUndef: true,
      romReuseLen: true,
      internEq: true,
      concatStr: "foobar",
      cmpLt: true,
      sameShape: true,
      icsHit: true,
      g1Val: 10,
      g2Val: 99,
      g3Val: 10,
      childXVal: 10,
      romWriteRc: 1, // ERR_ROM_IMMUTABLE
      frozenWriteRc: 2, // ERR_FROZEN
      delOk: true,
      arrLenBefore: 8,
      poppedVal: 21,
      arrElem2Val: 6,
      gcReclaimed: true,
      gcFreedMem: true,
      gcReusedSlot: true,
      oomOk: true,
    },
    { baseDir: SRC_DIR },
  );
});
