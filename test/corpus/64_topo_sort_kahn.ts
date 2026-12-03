// Real-world TypeScript Corpus #64: Kahn's Topological Sort + Cycle Detection on DAG
interface TopoResult {
  order: string[];
  hasCycle: boolean;
}

function topoSort(nodes: string[], edges: [string, string][]): TopoResult {
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    indeg.set(n, 0);
    adj.set(n, []);
  }
  for (const [u, v] of edges) {
    adj.get(u)!.push(v);
    indeg.set(v, (indeg.get(v) ?? 0) + 1);
  }
  const ready: string[] = [];
  for (const n of nodes) {
    if ((indeg.get(n) ?? 0) === 0) ready.push(n);
  }
  ready.sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const u = ready.shift()!;
    order.push(u);
    for (const v of adj.get(u) ?? []) {
      const nextDeg = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, nextDeg);
      if (nextDeg === 0) {
        ready.push(v);
        ready.sort();
      }
    }
  }
  return { order, hasCycle: order.length !== nodes.length };
}

const dag = topoSort(
  ["lexer", "parser", "scope", "ir", "verifier", "vm", "aot"],
  [
    ["lexer", "parser"],
    ["parser", "scope"],
    ["scope", "ir"],
    ["ir", "verifier"],
    ["verifier", "vm"],
    ["parser", "aot"],
  ],
);
const cyclic = topoSort(
  ["a", "b", "c"],
  [
    ["a", "b"],
    ["b", "c"],
    ["c", "a"],
  ],
);
return { dagOrder: dag.order, dagCycle: dag.hasCycle, cyclicDetected: cyclic.hasCycle };
