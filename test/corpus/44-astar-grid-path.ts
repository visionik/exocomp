// 44. A* Shortest-Path Grid Solver with Binary Min-Heap Priority Queue
interface HeapItem {
  key: number;
  f: number;
}

class MinHeap {
  private data: HeapItem[] = [];
  get size(): number { return this.data.length; }
  push(item: HeapItem): void {
    this.data.push(item);
    let i = this.data.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.data[p]!.f <= this.data[i]!.f) break;
      const tmp = this.data[p]!;
      this.data[p] = this.data[i]!;
      this.data[i] = tmp;
      i = p;
    }
  }
  pop(): HeapItem | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0]!;
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      let i = 0;
      const n = this.data.length;
      while (true) {
        let sm = i;
        const l = 2 * i + 1;
        const r = 2 * i + 2;
        if (l < n && this.data[l]!.f < this.data[sm]!.f) sm = l;
        if (r < n && this.data[r]!.f < this.data[sm]!.f) sm = r;
        if (sm === i) break;
        const tmp = this.data[i]!;
        this.data[i] = this.data[sm]!;
        this.data[sm] = tmp;
        i = sm;
      }
    }
    return top;
  }
}

const grid = [
  "S..#...",
  ".#.#.#.",
  ".#...#.",
  ".###.#.",
  ".....G.",
];
const H = grid.length;
const W = grid[0]!.length;
let start = 0;
let goal = 0;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const ch = grid[y]![x];
    if (ch === "S") start = y * W + x;
    if (ch === "G") goal = y * W + x;
  }
}

const gx = goal % W;
const gy = (goal / W) | 0;
const dist = new Int32Array(H * W).fill(999999);
const prev = new Int32Array(H * W).fill(-1);
dist[start] = 0;
const heap = new MinHeap();
heap.push({ key: start, f: Math.abs((start % W) - gx) + Math.abs(((start / W) | 0) - gy) });

const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
while (heap.size > 0) {
  const cur = heap.pop()!;
  if (cur.key === goal) break;
  const cx = cur.key % W;
  const cy = (cur.key / W) | 0;
  const cd = dist[cur.key]!;
  for (const [dx, dy] of dirs) {
    const nx = cx + dx!;
    const ny = cy + dy!;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (grid[ny]![nx] === "#") continue;
    const nk = ny * W + nx;
    if (cd + 1 < dist[nk]!) {
      dist[nk] = cd + 1;
      prev[nk] = cur.key;
      const h = Math.abs(nx - gx) + Math.abs(ny - gy);
      heap.push({ key: nk, f: cd + 1 + h });
    }
  }
}

const path: string[] = [];
let p = goal;
while (p >= 0) {
  path.push(`${p % W},${(p / W) | 0}`);
  p = prev[p]!;
}
path.reverse();
return { steps: dist[goal], pathLen: path.length, start: path[0], end: path[path.length - 1] };
