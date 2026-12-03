// 75. Wagner-Fischer Levenshtein Edit Distance & Alignment Backtrace
function levenshtein(a: string, b: string): { dist: number; ops: string } {
  const m: number = a.length;
  const n: number = b.length;
  const dp: number[][] = [];
  for (let i: number = 0; i <= m; i++) {
    const row: number[] = [];
    for (let j: number = 0; j <= n; j++) row.push(0);
    dp.push(row);
  }
  for (let i: number = 0; i <= m; i++) dp[i][0] = i;
  for (let j: number = 0; j <= n; j++) dp[0][j] = j;

  for (let i: number = 1; i <= m; i++) {
    for (let j: number = 1; j <= n; j++) {
      const cost: number = a[i - 1] === b[j - 1] ? 0 : 1;
      let best: number = dp[i - 1][j - 1] + cost;
      if (dp[i - 1][j] + 1 < best) best = dp[i - 1][j] + 1;
      if (dp[i][j - 1] + 1 < best) best = dp[i][j - 1] + 1;
      dp[i][j] = best;
    }
  }

  let i: number = m;
  let j: number = n;
  const rev: string[] = [];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && dp[i][j] === dp[i - 1][j - 1]) {
      rev.push("=");
      i -= 1;
      j -= 1;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      rev.push("R");
      i -= 1;
      j -= 1;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      rev.push("D");
      i -= 1;
    } else {
      rev.push("I");
      j -= 1;
    }
  }
  rev.reverse();
  return { dist: dp[m][n], ops: rev.join("") };
}

const r1 = levenshtein("kitten", "sitting");
const r2 = levenshtein("intention", "execution");
return `${r1.dist}:${r1.ops}|${r2.dist}:${r2.ops}`;
