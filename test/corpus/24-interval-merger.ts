// 24: Sweep-line interval merger & total covered duration calculator
type Interval = [number, number];

function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Interval[] = [ [sorted[0][0], sorted[0][1]] ];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

const input: Interval[] = [[10, 14], [1, 3], [2, 6], [8, 10], [15, 18], [16, 17]];
const merged = mergeIntervals(input);
const totalCovered = merged.reduce((s, iv) => s + (iv[1] - iv[0]), 0);
return { merged, totalCovered };
