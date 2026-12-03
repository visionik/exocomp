// Real-world TS Corpus #55: Linear-Space DP Glob Pattern Matcher (*, ?, [a-z])
function matchGlob(pattern: string, text: string): boolean {
  const m = pattern.length;
  const n = text.length;
  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < n) {
    if (pi < m && pattern[pi] === "[") {
      const close = pattern.indexOf("]", pi + 1);
      if (close > pi + 1) {
        const ch = text.charCodeAt(ti);
        let matched = false;
        let k = pi + 1;
        const negated = pattern[k] === "!" || pattern[k] === "^";
        if (negated) k++;
        while (k < close) {
          if (k + 2 < close && pattern[k + 1] === "-") {
            if (ch >= pattern.charCodeAt(k) && ch <= pattern.charCodeAt(k + 2)) matched = true;
            k += 3;
          } else {
            if (ch === pattern.charCodeAt(k)) matched = true;
            k += 1;
          }
        }
        if (negated) matched = !matched;
        if (matched) {
          pi = close + 1;
          ti++;
          continue;
        }
      }
    } else if (pi < m && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      pi++;
      ti++;
      continue;
    } else if (pi < m && pattern[pi] === "*") {
      starPi = pi;
      starTi = ti;
      pi++;
      continue;
    }

    if (starPi !== -1) {
      pi = starPi + 1;
      starTi++;
      ti = starTi;
    } else {
      return false;
    }
  }

  while (pi < m && pattern[pi] === "*") pi++;
  return pi === m;
}

const cases: Array<[string, string]> = [
  ["src/*.ts", "src/vm.ts"],
  ["src/*.ts", "src/vm.js"],
  ["log_[0-9][0-9].txt", "log_42.txt"],
  ["log_[0-9][0-9].txt", "log_4a.txt"],
  ["*a*b*c*", "xxaxxbxxcxx"],
  ["[!0-9]*", "abc123"],
  ["[!0-9]*", "9abc"],
  ["a?c*f", "axcdef"],
];

return cases.map(([p, s]) => matchGlob(p, s));
