// 34. LCS line-diff generator for AI code-editing agents
type DiffOp = { kind: "=" | "-" | "+"; line: string };

function diffLines(a: string[], b: string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  const dp = new Int32Array((m + 1) * (n + 1));
  const idx = (i: number, j: number): number => i * (n + 1) + j;

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[idx(i, j)] = dp[idx(i + 1, j + 1)] + 1;
      } else {
        const d1 = dp[idx(i + 1, j)];
        const d2 = dp[idx(i, j + 1)];
        dp[idx(i, j)] = d1 >= d2 ? d1 : d2;
      }
    }
  }

  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "=", line: a[i] });
      i++;
      j++;
    } else if (dp[idx(i + 1, j)] >= dp[idx(i, j + 1)]) {
      out.push({ kind: "-", line: a[i] });
      i++;
    } else {
      out.push({ kind: "+", line: b[j] });
      j++;
    }
  }
  while (i < m) out.push({ kind: "-", line: a[i++] });
  while (j < n) out.push({ kind: "+", line: b[j++] });
  return out;
}

const before = ["fn main() {", "  x = 1", "  y = 2", "  return x + y", "}"];
const after = ["fn main() {", "  x = 1", "  y = 20", "  z = 3", "  return x + y + z", "}"];
const ops = diffLines(before, after);
const summary = ops.map((o) => `${o.kind}${o.line.trim()}`).join("|");
const added = ops.filter((o) => o.kind === "+").length;
const removed = ops.filter((o) => o.kind === "-").length;
return { added, removed, total: ops.length, summary };
