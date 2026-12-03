// 46. Tarjan's Strongly Connected Components (SCC) Algorithm on Directed Graph
function tarjanScc(n: number, edges: Array<[number, number]>): number[][] {
  const adj: number[][] = [];
  for (let i = 0; i < n; i++) adj.push([]);
  for (const [u, v] of edges) adj[u]!.push(v);

  let index = 0;
  const indices = new Int32Array(n).fill(-1);
  const lowlink = new Int32Array(n).fill(0);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const sccs: number[][] = [];

  function strongConnect(v: number): void {
    indices[v] = index;
    lowlink[v] = index;
    index++;
    stack.push(v);
    onStack[v] = 1;

    for (const w of adj[v]!) {
      if (indices[w] === -1) {
        strongConnect(w);
        if (lowlink[w]! < lowlink[v]!) lowlink[v] = lowlink[w]!;
      } else if (onStack[w] === 1) {
        if (indices[w]! < lowlink[v]!) lowlink[v] = indices[w]!;
      }
    }

    if (lowlink[v] === indices[v]) {
      const comp: number[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack[w] = 0;
        comp.push(w);
        if (w === v) break;
      }
      comp.sort((a, b) => a - b);
      sccs.push(comp);
    }
  }

  for (let i = 0; i < n; i++) {
    if (indices[i] === -1) strongConnect(i);
  }
  sccs.sort((a, b) => a[0]! - b[0]!);
  return sccs;
}

const edges: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 0],
  [1, 3], [3, 4], [4, 5], [5, 3],
  [4, 6], [6, 7],
];
const sccs = tarjanScc(8, edges);
return { count: sccs.length, sccs };
