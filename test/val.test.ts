import test from "node:test";
import { resolve } from "node:path";
import { assertVerin3EnginesEqual } from "./diff-harness.ts";

const SRC_DIR = resolve("src");

test("src/val.verin: 64-bit NaN-boxed JSVal, Smi, IEEE-754 floats, ROM handles, ToInt32 across all 3 engines", () => {
  const driver = `
use ./val

u = val.mkUndefined()
nl = val.mkNull()
bt = val.mkBool(true)
bf = val.mkBool(false)
uninit = val.mkUninit()

s0 = val.mkSmi(0)
sPos = val.mkSmi(42)
sNeg = val.mkSmi(-123456)
sMin = val.mkSmi(-2147483648)
sMax = val.mkSmi(2147483647)

fPi = val.mkNum(3.141592653589793)
fInt = val.mkNum(99.0)
fBig = val.mkNum(3000000000.0)
fNegZ = val.mkNum(-0.0)
fPosZ = val.mkNum(0.0)
fNan = val.mkNum(0.0 / 0.0)
fInf = val.mkNum(1.0 / 0.0)
fNegInf = val.mkNum(-1.0 / 0.0)

isoStr = val.mkStr(17)
romStr = val.mkRomStr(5)
isoObj = val.mkObj(3)
romObj = val.mkRomObj(2)
arrV = val.mkArr(11)
prxV = val.mkProxy(4)
fnV = val.mkClosure(9)

return {
  // Primitive predicates
  uOk: val.isUndefined(u.hi, u.lo) && val.isNullish(u.hi, u.lo) && !val.isTruthyNonStr(u.hi, u.lo),
  nlOk: val.isNull(nl.hi, nl.lo) && val.isNullish(nl.hi, nl.lo) && !val.isTruthyNonStr(nl.hi, nl.lo),
  btOk: val.isBool(bt.hi, bt.lo) && val.isTruthyNonStr(bt.hi, bt.lo),
  bfOk: val.isBool(bf.hi, bf.lo) && !val.isTruthyNonStr(bf.hi, bf.lo),
  uninitOk: val.isUninit(uninit.hi, uninit.lo),

  // Smi roundtrip
  s0Val: val.decodeSmiLo(s0.lo),
  sPosVal: val.decodeSmiLo(sPos.lo),
  sNegVal: val.decodeSmiLo(sNeg.lo),
  sMinVal: val.decodeSmiLo(sMin.lo),
  sMaxVal: val.decodeSmiLo(sMax.lo),
  s0Truthy: val.isTruthyNonStr(s0.hi, s0.lo),
  sNegTruthy: val.isTruthyNonStr(sNeg.hi, sNeg.lo),

  // mkNum boxing & IEEE-754 special values
  fPiIsFloat: val.isFloat(fPi.hi) && val.isNum(fPi.hi) && val.isFiniteNum(fPi.hi, fPi.lo),
  fPiExact: val.toFloat(fPi.hi, fPi.lo) == 3.141592653589793,
  fIntIsSmi: val.isSmi(fInt.hi) && val.decodeSmiLo(fInt.lo) == 99,
  fBigIsFloat: val.isFloat(fBig.hi) && val.toFloat(fBig.hi, fBig.lo) == 3000000000.0,
  fNegZOk: val.isNegZero(fNegZ.hi, fNegZ.lo) && !val.isTruthyNonStr(fNegZ.hi, fNegZ.lo),
  negZeqPosZ: val.strictEqFast(fNegZ.hi, fNegZ.lo, fPosZ.hi, fPosZ.lo),
  fNanCanon: fNan.hi == val.CANON_NAN_HI && fNan.lo == 0 && val.isNanVal(fNan.hi, fNan.lo),
  nanNeqNan: !val.strictEqFast(fNan.hi, fNan.lo, fNan.hi, fNan.lo),
  fInfOk: !val.isFiniteNum(fInf.hi, fInf.lo) && val.isTruthyNonStr(fInf.hi, fInf.lo),
  fNegInfOk: !val.isFiniteNum(fNegInf.hi, fNegInf.lo) && val.toFloat(fNegInf.hi, fNegInf.lo) < -1000000.0,

  // ROM vs Isolate handles
  isoStrOk: val.isStr(isoStr.hi) && !val.isRomHandle(isoStr.lo) && val.handleIndex(isoStr.lo) == 17,
  romStrOk: val.isStr(romStr.hi) && val.isRomHandle(romStr.lo) && val.handleIndex(romStr.lo) == 5,
  isoObjOk: val.isObj(isoObj.hi) && !val.isRomHandle(isoObj.lo) && val.handleIndex(isoObj.lo) == 3,
  romObjOk: val.isObj(romObj.hi) && val.isRomHandle(romObj.lo) && val.handleIndex(romObj.lo) == 2,
  arrOk: val.isObj(arrV.hi) && val.isArr(arrV.hi) && val.handleIndex(arrV.lo) == 11,
  prxOk: val.isObj(prxV.hi) && val.isProxy(prxV.hi) && val.handleIndex(prxV.lo) == 4,
  fnOk: val.isFn(fnV.hi) && val.isClosure(fnV.hi) && val.handleIndex(fnV.lo) == 9,

  // Strict equality across Smi and float
  smiEqFloat: val.strictEqFast(sPos.hi, sPos.lo, val.mkFloat(42.0).hi, val.mkFloat(42.0).lo),
  primNeq: !val.strictEqFast(u.hi, u.lo, nl.hi, nl.lo),

  // ECMA-262 ToInt32 / ToUint32
  i32Neg: val.toInt32(-3.9),
  i32Wrap: val.toInt32(4294967297.0),
  i32High: val.toInt32(2147483648.0),
  i32Nan: val.toInt32(0.0 / 0.0),
  i32Inf: val.toInt32(1.0 / 0.0),
  u32Neg: val.toUint32(-1.0),
}
`;

  assertVerin3EnginesEqual(
    driver,
    {
      uOk: true,
      nlOk: true,
      btOk: true,
      bfOk: true,
      uninitOk: true,
      s0Val: 0,
      sPosVal: 42,
      sNegVal: -123456,
      sMinVal: -2147483648,
      sMaxVal: 2147483647,
      s0Truthy: false,
      sNegTruthy: true,
      fPiIsFloat: true,
      fPiExact: true,
      fIntIsSmi: true,
      fBigIsFloat: true,
      fNegZOk: true,
      negZeqPosZ: true,
      fNanCanon: true,
      nanNeqNan: true,
      fInfOk: true,
      fNegInfOk: true,
      isoStrOk: true,
      romStrOk: true,
      isoObjOk: true,
      romObjOk: true,
      arrOk: true,
      prxOk: true,
      fnOk: true,
      smiEqFloat: true,
      primNeq: true,
      i32Neg: -3,
      i32Wrap: 1,
      i32High: -2147483648,
      i32Nan: 0,
      i32Inf: 0,
      u32Neg: 4294967295,
    },
    { baseDir: SRC_DIR },
  );
});
