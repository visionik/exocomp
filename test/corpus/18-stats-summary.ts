// 18: Descriptive statistics kernel (mean, median, p95, min/max, integer variance)
interface Stats {
  n: number;
  min: number;
  max: number;
  mean: number;
  median: number;
  p95: number;
  sumSqDev: number;
}

function computeStats(xs: number[]): Stats {
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((a, b) => a + b, 0);
  const mean = sum / n;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
  let sumSqDev = 0;
  for (let i = 0; i < n; i++) {
    const d = sorted[i] - mean;
    sumSqDev += d * d;
  }
  return { n, min: sorted[0], max: sorted[n - 1], mean, median, p95, sumSqDev };
}

return computeStats([12, 4, 8, 16, 20, 8, 12, 4]);
