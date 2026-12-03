// 33. Kahn's topological sort + cycle detector for AI task DAG planning
interface TaskNode {
  id: string;
  deps: string[];
  cost: number;
}

function planDag(tasks: TaskNode[]): { ok: boolean; order: string[]; criticalCost: number } {
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const costMap = new Map<string, number>();

  for (const t of tasks) {
    indeg.set(t.id, t.deps.length);
    adj.set(t.id, []);
    costMap.set(t.id, t.cost);
  }
  for (const t of tasks) {
    for (const d of t.deps) {
      const list = adj.get(d);
      if (list) list.push(t.id);
    }
  }

  const ready: string[] = [];
  for (const t of tasks) {
    if ((indeg.get(t.id) ?? 0) === 0) ready.push(t.id);
  }
  ready.sort();

  const order: string[] = [];
  const earliest = new Map<string, number>();
  while (ready.length > 0) {
    const u = ready.shift()!;
    order.push(u);
    const finishU = (earliest.get(u) ?? 0) + (costMap.get(u) ?? 0);
    const nexts = adj.get(u) ?? [];
    for (const v of nexts) {
      const prev = earliest.get(v) ?? 0;
      if (finishU > prev) earliest.set(v, finishU);
      const deg = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, deg);
      if (deg === 0) {
        ready.push(v);
        ready.sort();
      }
    }
  }

  let criticalCost = 0;
  for (const t of tasks) {
    const fin = (earliest.get(t.id) ?? 0) + t.cost;
    if (fin > criticalCost) criticalCost = fin;
  }
  return { ok: order.length === tasks.length, order, criticalCost };
}

const valid = planDag([
  { id: "fetch", deps: [], cost: 3 },
  { id: "auth", deps: [], cost: 2 },
  { id: "parse", deps: ["fetch"], cost: 4 },
  { id: "verify", deps: ["auth", "parse"], cost: 5 },
  { id: "emit", deps: ["verify"], cost: 1 },
]);
const cyclic = planDag([
  { id: "a", deps: ["b"], cost: 1 },
  { id: "b", deps: ["a"], cost: 1 },
]);

return {
  validOk: valid.ok,
  order: valid.order.join(">"),
  criticalCost: valid.criticalCost,
  cyclicOk: cyclic.ok,
};
