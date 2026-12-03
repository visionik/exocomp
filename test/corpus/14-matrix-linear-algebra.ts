// 14: Float64Array dense matrix multiply, transpose, and Frobenius norm squared
function matMul(a: Float64Array, b: Float64Array, n: number): Float64Array {
  const out = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) {
        sum += a[i * n + k] * b[k * n + j];
      }
      out[i * n + j] = sum;
    }
  }
  return out;
}

function transpose(a: Float64Array, n: number): Float64Array {
  const out = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      out[j * n + i] = a[i * n + j];
    }
  }
  return out;
}

const A = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
const B = new Float64Array([9, 8, 7, 6, 5, 4, 3, 2, 1]);
const C = matMul(A, B, 3);
const CT = transpose(C, 3);

let frobSq = 0;
const flat: number[] = [];
for (let i = 0; i < 9; i++) {
  frobSq += C[i] * C[i];
  flat.push(CT[i]);
}

return { frobSq, diag: [C[0], C[4], C[8]], transposed: flat };
