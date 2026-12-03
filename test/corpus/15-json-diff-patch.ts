// 15: Recursive JSON structural diff & patch applier + JSON roundtrip
interface PatchOp {
  op: "add" | "replace" | "remove";
  key: string;
  value?: any;
}

function diffObjects(a: any, b: any): PatchOp[] {
  const ops: PatchOp[] = [];
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  const aSet = new Set(aKeys);
  const bSet = new Set(bKeys);

  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (!bSet.has(k)) {
      ops.push({ op: "remove", key: k });
    } else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      ops.push({ op: "replace", key: k, value: b[k] });
    }
  }
  for (let i = 0; i < bKeys.length; i++) {
    const k = bKeys[i];
    if (!aSet.has(k)) {
      ops.push({ op: "add", key: k, value: b[k] });
    }
  }
  return ops;
}

function applyPatch(base: any, ops: PatchOp[]): any {
  const clone = JSON.parse(JSON.stringify(base));
  for (let i = 0; i < ops.length; i++) {
    const p = ops[i];
    if (p.op === "remove") delete clone[p.key];
    else clone[p.key] = p.value;
  }
  return clone;
}

const v1 = { name: "exocomp", version: 1, flags: ["safe"], legacy: true };
const v2 = { name: "exocomp", version: 2, flags: ["safe", "fast"], native: true };
const patch = diffObjects(v1, v2);
const rebuilt = applyPatch(v1, patch);

return { patchCount: patch.length, matches: JSON.stringify(rebuilt) === JSON.stringify(v2), rebuilt };
