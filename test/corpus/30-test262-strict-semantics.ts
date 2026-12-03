// 30: Test262-style strict ECMAScript edge semantics
const negZero = -0;
const posZero = 0;

const obj = { a: 1, b: 2 };
Object.freeze(obj);
let freezeThrew = false;
try {
  (obj as any).a = 99;
} catch (e) {
  freezeThrew = e instanceof TypeError;
}

const proto = { greet(): string { return "hi"; } };
const child = Object.create(proto);
child.own = 7;

return {
  isNegPos: Object.is(negZero, posZero),
  isNanNan: Object.is(NaN, NaN),
  eqNegPos: negZero === posZero,
  frozen: Object.isFrozen(obj),
  freezeThrew,
  hasOwn: Object.hasOwn(child, "own"),
  hasInherited: Object.hasOwn(child, "greet"),
  greeted: child.greet(),
  isInt1: Number.isInteger(5.0),
  isInt2: Number.isInteger(5.5),
  isFin: Number.isFinite(1 / 0),
  imul: Math.imul(0xffffffff, 5),
  clz: Math.clz32(16),
  typeofNull: typeof null,
  typeofUndeclared: typeof neverDeclaredIdentifier123,
};
