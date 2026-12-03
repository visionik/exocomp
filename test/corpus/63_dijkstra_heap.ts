// Real-world TypeScript Corpus #63: Binary Min-Heap + Dijkstra shortest paths
interface Edge {
  to: number;
  w: number;
}

interface HeapItem {
  node: number;
  dist: number;
}

class MinHeap {
  private items: HeapItem[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: HeapItem): void {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p].dist <= this.items[i].dist) break;
      const tmp = this.items[p];
      this.items[p] = this.items[i];
      this.items[i] = tmp;
      i = p;
    }
  }

  pop(): HeapItem | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      let i = 0;
      const n = this.items.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.items[l].dist < this.items[best].dist) best = l;
        if (r < n && this.items[r].dist < this.items[best].dist) best = r;
        if (best === i) break;
        const tmp = this.items[i];
        this.items[i] = this.items[best];
        this.items[best] = tmp;
        i = best;
      }
    }
    return top;
  }
}

function dijkstra(n: number, adj: Edge[][], src: number): { dist: number[]; prev: number[] } {
  const dist: number[] = [];
  const prev: number[] = [];
  for (let i = 0; i < n; i++) {
    dist.push(1e12);
    prev.push(-1);
  }
  dist[src] = 0;
  const pq = new MinHeap();
  pq.push({ node: src, dist: 0 });
  while (pq.size > 0) {
    const cur = pq.pop()!;
    if (cur.dist > dist[cur.node]) continue;
    for (const e of adj[cur.node]) {
      const nd = cur.dist + e.w;
      if (nd < dist[e.to]) {
        dist[e.to] = nd;
        prev[e.to] = cur.node;
        pq.push({ node: e.to, dist: nd });
      }
    }
  }
  return { dist, prev };
}

const adj: Edge[][] = [
  [{ to: 1, w: 4 }, { to: 2, w: 2 }],
  [{ to: 2, w: 5 }, { to: 3, w: 10 }],
  [{ to: 4, w: 3 }],
  [{ to: 5, w: 11 }],
  [{ to: 3, w: 4 }, { to: 5, w: 15 }],
  [],
];
const res = dijkstra(6, adj, 0);
const path: number[] = [];
for (let cur = 5; cur !== -1; cur = res.prev[cur]) path.push(cur);
path.reverse();
return { dists: res.dist, path0to5: path };
