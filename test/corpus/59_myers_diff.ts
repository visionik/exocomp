// Real-world TS Corpus #59: Line-Level Diff Engine via LCS DP Reconstruction
interface DiffOp {
  op: "=" | "+" | "-";
  line: string;
}

function diffLines(a: string[], b: string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = [];
  for (let i = 0; i <= m; i++) dp.push(new Array(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = 1 + dp[i + 1][j + 1];
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ op: "=", line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ op: "-", line: a[i] });
      i++;
    } else {
      out.push({ op: "+", line: b[j] });
      j++;
    }
  }
  while (i < m) out.push({ op: "-", line: a[i++] });
  while (j < n) out.push({ op: "+", line: b[j++] });
  return out;
}

const oldDoc = ["header", "alpha", "beta", "gamma", "footer"];
const newDoc = ["header", "alpha", "beta-2", "gamma", "delta", "footer"];
const script = diffLines(oldDoc, newDoc);
const adds = script.filter((d) => d.op === "+").length;
const dels = script.filter((d) => d.op === "-").length;
const rebuilt = script.filter((d) => d.op !== "-").map((d) => d.line);
return { adds, dels, exactRebuild: rebuilt.join("|") === newDoc.join("|"), ops: script.map((d) => d.op + d.line) };
