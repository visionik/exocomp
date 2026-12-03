// 79. Gaussian Elimination with Partial Pivoting Linear System Solver (Ax = b)
function solveLinear(aIn: number[][], bIn: number[]): number[] {
  const n: number = bIn.length;
  const a: number[][] = aIn.map((row: number[]): number[] => row.slice());
  const b: number[] = bIn.slice();

  for (let col: number = 0; col < n; col++) {
    let pivot: number = col;
    let maxAbs: number = Math.abs(a[col][col]);
    for (let row: number = col + 1; row < n; row++) {
      const v: number = Math.abs(a[row][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = row;
      }
    }
    if (pivot !== col) {
      const tmpRow: number[] = a[col];
      a[col] = a[pivot];
      a[pivot] = tmpRow;
      const tmpB: number = b[col];
      b[col] = b[pivot];
      b[pivot] = tmpB;
    }
    const diag: number = a[col][col];
    for (let row: number = col + 1; row < n; row++) {
      const factor: number = a[row][col] / diag;
      for (let k: number = col; k < n; k++) {
        a[row][k] -= factor * a[col][k];
      }
      b[row] -= factor * b[col];
    }
  }

  const x: number[] = [];
  for (let i: number = 0; i < n; i++) x.push(0);
  for (let i: number = n - 1; i >= 0; i--) {
    let s: number = b[i];
    for (let j: number = i + 1; j < n; j++) s -= a[i][j] * x[j];
    x[i] = s / a[i][i];
  }
  return x;
}

const A: number[][] = [
  [2, 1, -1],
  [-3, -1, 2],
  [-2, 1, 2],
];
const b: number[] = [8, -11, -3];
const x: number[] = solveLinear(A, b);
return x.map((v: number): number => Math.round(v * 1000) / 1000).join(",");
