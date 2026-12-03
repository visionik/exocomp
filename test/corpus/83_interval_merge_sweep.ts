// 83. Sweep-Line Interval Merger & Total Coverage Metric
interface Interval {
  start: number;
  end: number;
}

function mergeIntervals(items: Interval[]): Interval[] {
  if (items.length === 0) return [];
  const sorted: Interval[] = items
    .map((it: Interval): Interval => ({ start: it.start, end: it.end }))
    .sort((a: Interval, b: Interval): number => (a.start !== b.start ? a.start - b.start : a.end - b.end));

  const merged: Interval[] = [sorted[0]];
  for (let i: number = 1; i < sorted.length; i++) {
    const prev: Interval = merged[merged.length - 1];
    const cur: Interval = sorted[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

const spans: Interval[] = [
  { start: 10, end: 18 },
  { start: 1, end: 5 },
  { start: 3, end: 7 },
  { start: 20, end: 25 },
  { start: 15, end: 21 },
  { start: 30, end: 32 },
  { start: 5, end: 6 },
];

const out: Interval[] = mergeIntervals(spans);
let covered: number = 0;
for (const iv of out) covered += iv.end - iv.start;
const desc: string = out.map((iv: Interval): string => `[${iv.start},${iv.end}]`).join(",");
return `n=${out.length}:cov=${covered}:${desc}`;
