// 71. Disjoint Set Union (path compression + union by rank) & Kruskal MST
interface Edge {
  u: number;
  v: number;
  w: number;
}

class DisjointSet {
  parent: number[];
  rank: number[];
  components: number;

  constructor(n: number) {
    this.parent = [];
    this.rank = [];
    this.components = n;
    for (let i: number = 0; i < n; i++) {
      this.parent.push(i);
      this.rank.push(0);
    }
  }

  find(x: number): number {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }

  union(a: number, b: number): boolean {
    const ra: number = this.find(a);
    const rb: number = this.find(b);
    if (ra === rb) return false;
    if (this.rank[ra] < this.rank[rb]) {
      this.parent[ra] = rb;
    } else if (this.rank[ra] > this.rank[rb]) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] += 1;
    }
    this.components -= 1;
    return true;
  }
}

function kruskalMst(n: number, edges: Edge[]): { weight: number; chosen: number; comps: number } {
  const sorted: Edge[] = edges.slice().sort((a: Edge, b: Edge): number => a.w - b.w || a.u - b.u || a.v - b.v);
  const dsu = new DisjointSet(n);
  let weight: number = 0;
  let chosen: number = 0;
  for (const e of sorted) {
    if (dsu.union(e.u, e.v)) {
      weight += e.w;
      chosen += 1;
    }
  }
  return { weight, chosen, comps: dsu.components };
}

const edges: Edge[] = [
  { u: 0, v: 1, w: 4 },
  { u: 0, v: 2, w: 3 },
  { u: 1, v: 2, w: 1 },
  { u: 1, v: 3, w: 2 },
  { u: 2, v: 3, w: 4 },
  { u: 3, v: 4, w: 2 },
  { u: 4, v: 5, w: 6 },
  { u: 2, v: 5, w: 5 },
];
const res = kruskalMst(6, edges);
return `${res.weight}:${res.chosen}:${res.comps}`;
