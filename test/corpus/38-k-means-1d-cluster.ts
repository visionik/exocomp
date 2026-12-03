// 38. Deterministic 1D k-means clustering over Float64Array with SSE metric
function kMeans1D(pts: Float64Array, k: number, iters: number): { centers: number[]; counts: number[]; sse: number } {
  const n = pts.length;
  const centers = new Float64Array(k);
  for (let c = 0; c < k; c++) {
    centers[c] = pts[Math.floor((c * n) / k)];
  }
  const assign = new Int32Array(n);
  const sums = new Float64Array(k);
  const counts = new Int32Array(k);

  for (let it = 0; it < iters; it++) {
    sums.fill(0);
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const x = pts[i];
      let bestC = 0;
      let bestD = Math.abs(x - centers[0]);
      for (let c = 1; c < k; c++) {
        const d = Math.abs(x - centers[c]);
        if (d < bestD) {
          bestD = d;
          bestC = c;
        }
      }
      assign[i] = bestC;
      sums[bestC] += x;
      counts[bestC] += 1;
    }
    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) centers[c] = sums[c] / counts[c];
    }
  }

  let sse = 0;
  for (let i = 0; i < n; i++) {
    const diff = pts[i] - centers[assign[i]];
    sse += diff * diff;
  }
  const cArr = Array.from(centers).sort((a, b) => a - b);
  return {
    centers: cArr.map((v) => Math.round(v * 100) / 100),
    counts: Array.from(counts).sort((a, b) => a - b),
    sse: Math.round(sse * 100) / 100,
  };
}

const data = new Float64Array([1, 2, 1.5, 2.5, 10, 11, 10.5, 11.5, 25, 26, 25.5, 26.5]);
return kMeans1D(data, 3, 12);
