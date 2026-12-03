// 13: Dijkstra weighted directed graph shortest-path algorithm
interface Edge {
  to: number;
  weight: number;
}

function dijkstra(n: number, adj: Edge[][], start: number, goal: number): { dist: number; path: number[] } {
  const INF = 1000000000;
  const dist: number[] = [];
  const prev: number[] = [];
  const visited: boolean[] = [];
  for (let i = 0; i < n; i++) {
    dist.push(INF);
    prev.push(-1);
    visited.push(false);
  }
  dist[start] = 0;

  for (let step = 0; step < n; step++) {
    let u = -1;
    let best = INF;
    for (let i = 0; i < n; i++) {
      if (!visited[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u < 0) break;
    visited[u] = true;
    const edges = adj[u];
    for (let e = 0; e < edges.length; e++) {
      const { to, weight } = edges[e];
      const nd = dist[u] + weight;
      if (nd < dist[to]) {
        dist[to] = nd;
        prev[to] = u;
      }
    }
  }

  const path: number[] = [];
  let cur = goal;
  while (cur >= 0) {
    path.push(cur);
    cur = prev[cur];
  }
  path.reverse();
  return { dist: dist[goal], path };
}

const adj: Edge[][] = [
  [{ to: 1, weight: 4 }, { to: 2, weight: 1 }],
  [{ to: 3, weight: 1 }],
  [{ to: 1, weight: 2 }, { to: 3, weight: 5 }],
  [{ to: 4, weight: 3 }],
  [],
];

return dijkstra(5, adj, 0, 4);
