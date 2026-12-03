// 91. Kahn's Topological Sort DAG Task Scheduler with Lexicographic Tie-Breaking & Cycle Check
interface DagResult {
  order: string[];
  hasCycle: boolean;
}

function topoSort(nodes: string[], edges: Array<[string, string]>): DagResult {
  const indeg: Record<string, number> = {};
  const adj: Record<string, string[]> = {};
  for (const n of nodes) {
    indeg[n] = 0;
    adj[n] = [];
  }
  for (const e of edges) {
    adj[e[0]].push(e[1]);
    indeg[e[1]] += 1;
  }

  const ready: string[] = [];
  for (const n of nodes) {
    if (indeg[n] === 0) ready.push(n);
  }
  ready.sort();

  const order: string[] = [];
  while (ready.length > 0) {
    const cur: string = ready.shift() as string;
    order.push(cur);
    for (const nxt of adj[cur]) {
      indeg[nxt] -= 1;
      if (indeg[nxt] === 0) {
        ready.push(nxt);
        ready.sort();
      }
    }
  }
  return { order, hasCycle: order.length !== nodes.length };
}

const r1: DagResult = topoSort(
  ["parse", "lex", "ir", "verify", "aot", "run"],
  [
    ["lex", "parse"],
    ["parse", "ir"],
    ["ir", "verify"],
    ["verify", "aot"],
    ["aot", "run"],
    ["verify", "run"],
  ],
);
const r2: DagResult = topoSort(["a", "b", "c"], [["a", "b"], ["b", "c"], ["c", "a"]]);
return `dag=${r1.order.join("->")}:cyc1=${r1.hasCycle}:cyc2=${r2.hasCycle}`;
