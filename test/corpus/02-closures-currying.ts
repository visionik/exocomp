// 02: Closures, currying, memoization, and per-iteration lexical upvalue capture
type UnaryFn<T, R> = (x: T) => R;

function memoize(fn: UnaryFn<number, number>): UnaryFn<number, number> {
  const cache = new Map();
  return (x: number): number => {
    if (cache.has(x)) return cache.get(x);
    const v = fn(x);
    cache.set(x, v);
    return v;
  };
}

let calls = 0;
const square = memoize((n: number): number => {
  calls += 1;
  return n * n;
});

const adders: Array<(x: number) => number> = [];
for (let i = 1; i <= 5; i++) {
  adders.push((x: number) => x + i);
}

const sumAdders = adders.reduce((acc, f) => acc + f(10), 0);
const sqSum = square(4) + square(5) + square(4) + square(6) + square(5);
return { sumAdders, sqSum, calls };
