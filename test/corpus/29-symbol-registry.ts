// 29: Symbol global registry + Set algebra (union, intersection, difference, symmetricDifference)
function setUnion<T>(a: Set<T>, b: Set<T>): T[] {
  const out = new Set<T>();
  a.forEach((v) => out.add(v));
  b.forEach((v) => out.add(v));
  const arr: T[] = [];
  out.forEach((v) => arr.push(v));
  return arr;
}

function setIntersect<T>(a: Set<T>, b: Set<T>): T[] {
  const arr: T[] = [];
  a.forEach((v) => {
    if (b.has(v)) arr.push(v);
  });
  return arr;
}

function setDiff<T>(a: Set<T>, b: Set<T>): T[] {
  const arr: T[] = [];
  a.forEach((v) => {
    if (!b.has(v)) arr.push(v);
  });
  return arr;
}

const sA = new Set([1, 2, 3, 4]);
const sB = new Set([3, 4, 5, 6]);

const sym1 = Symbol("tag");
const sym2 = Symbol("tag");
const reg1 = Symbol.for("app.token");
const reg2 = Symbol.for("app.token");

return {
  union: setUnion(sA, sB),
  inter: setIntersect(sA, sB),
  diff: setDiff(sA, sB),
  uniqueLocal: sym1 !== sym2,
  sharedGlobal: reg1 === reg2,
  globalKey: Symbol.keyFor(reg1),
};
