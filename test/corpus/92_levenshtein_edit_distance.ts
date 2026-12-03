// 92. Dynamic Programming Levenshtein Edit Distance & Fuzzy Nearest Command Matcher
function levenshtein(a: string, b: string): number {
  const m: number = a.length;
  const n: number = b.length;
  let prev: number[] = new Array<number>(n + 1);
  let cur: number[] = new Array<number>(n + 1);
  for (let j: number = 0; j <= n; j++) prev[j] = j;

  for (let i: number = 1; i <= m; i++) {
    cur[0] = i;
    for (let j: number = 1; j <= n; j++) {
      const cost: number = a[i - 1] === b[j - 1] ? 0 : 1;
      const del: number = prev[j] + 1;
      const ins: number = cur[j - 1] + 1;
      const sub: number = prev[j - 1] + cost;
      cur[j] = Math.min(del, Math.min(ins, sub));
    }
    const tmp: number[] = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[n];
}

function closestCommand(input: string, cmds: string[]): string {
  let best: string = cmds[0];
  let bestD: number = 1e9;
  for (const c of cmds) {
    const d: number = levenshtein(input, c);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return `${best}(${bestD})`;
}

const cmds: string[] = ["eval", "check", "explain", "profile", "serve", "inspect", "snapshot"];
const d1: number = levenshtein("kitten", "sitting");
const d2: number = levenshtein("exocomp", "exacomp");
const m1: string = closestCommand("profil", cmds);
const m2: string = closestCommand("explian", cmds);
return `d1=${d1}:d2=${d2}:m1=${m1}:m2=${m2}`;
