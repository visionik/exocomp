// Real-world TS Corpus #58: Doolittle LU Decomposition & Linear System Solver (Ax = b)
function solveLinear(A: number[][], b: number[]): number[] {
  const n = A.length;
  const L: number[][] = [];
  const U: number[][] = [];
  for (let i = 0; i < n; i++) {
    L.push(new Array(n).fill(0));
    U.push(new Array(n).fill(0));
  }

  for (let i = 0; i < n; i++) {
    for (let k = i; k < n; k++) {
      let sum = 0;
      for (let j = 0; j < i; j++) sum += L[i][j] * U[j][k];
      U[i][k] = A[i][k] - sum;
    }
    L[i][i] = 1;
    for (let k = i + 1; k < n; k++) {
      let sum = 0;
      for (let j = 0; j < i; j++) sum += L[k][j] * U[j][i];
      L[k][i] = (A[k][i] - sum) / U[i][i];
    }
  }

  // Forward substitution: Ly = b
  const y: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < i; j++) sum += L[i][j] * y[j];
    y[i] = b[i] - sum;
  }

  // Back substitution: Ux = y
  const x: number[] = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = 0;
    for (let j = i + 1; j < n; j++) sum += U[i][j] * x[j];
    x[i] = (y[i] - sum) / U[i][i];
  }
  return x;
}

const A = [
  [4, 2, 1, 0],
  [2, 5, 2, 1],
  [1, 2, 6, 2],
  [0, 1, 2, 5],
];
const b = [11, 22, 33, 28];
const x = solveLinear(A, b);
let maxErr = 0;
for (let i = 0; i < A.length; i++) {
  let dot = 0;
  for (let j = 0; j < A.length; j++) dot += A[i][j] * x[j];
  maxErr = Math.max(maxErr, Math.abs(dot - b[i]));
}
return {
  xRounded: x.map((v) => Math.round(v * 1000) / 1000),
  accurate: maxErr < 1e-10,
};
