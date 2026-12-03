// 98. RFC 6902 JSON Patch (add / remove / replace / test) Applier
interface PatchOp {
  op: "add" | "remove" | "replace" | "test";
  path: string;
  value?: unknown;
}

function applyJsonPatch(doc: Record<string, unknown>, ops: PatchOp[]): { ok: boolean; doc: Record<string, unknown> } {
  const root: Record<string, unknown> = JSON.parse(JSON.stringify(doc));
  for (const step of ops) {
    const segs: string[] = step.path.slice(1).split("/");
    let cur: Record<string, unknown> = root;
    for (let i: number = 0; i < segs.length - 1; i++) {
      cur = cur[segs[i]] as Record<string, unknown>;
    }
    const key: string = segs[segs.length - 1];
    if (step.op === "add" || step.op === "replace") {
      cur[key] = step.value;
    } else if (step.op === "remove") {
      delete cur[key];
    } else if (step.op === "test") {
      if (JSON.stringify(cur[key]) !== JSON.stringify(step.value)) {
        return { ok: false, doc: root };
      }
    }
  }
  return { ok: true, doc: root };
}

const base: Record<string, unknown> = {
  service: "exocomp",
  limits: { fuel: 100000, memMb: 16 },
  tags: ["sandbox"],
};

const res = applyJsonPatch(base, [
  { op: "test", path: "/service", value: "exocomp" },
  { op: "replace", path: "/limits/fuel", value: 500000 },
  { op: "add", path: "/limits/simd", value: true },
  { op: "remove", path: "/tags" },
]);

const lim = res.doc.limits as Record<string, unknown>;
return `ok=${res.ok}:fuel=${lim.fuel}:simd=${lim.simd}:hasTags=${res.doc.tags !== undefined}`;
