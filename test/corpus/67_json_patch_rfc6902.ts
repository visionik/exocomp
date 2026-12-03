// Real-world TypeScript Corpus #67: RFC 6902 JSON Patch evaluator (add, remove, replace, copy, test)
interface PatchOp {
  op: "add" | "remove" | "replace" | "copy" | "test";
  path: string;
  from?: string;
  value?: unknown;
}

function splitPointer(ptr: string): string[] {
  if (ptr === "" || ptr === "/") return [];
  return ptr
    .slice(1)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function getAt(doc: any, tokens: string[]): any {
  let cur = doc;
  for (const t of tokens) cur = cur[t];
  return cur;
}

function applyPatch(input: any, ops: PatchOp[]): any {
  const doc = JSON.parse(JSON.stringify(input));
  for (const op of ops) {
    const tokens = splitPointer(op.path);
    const parent = getAt(doc, tokens.slice(0, -1));
    const key = tokens[tokens.length - 1];
    if (op.op === "add") {
      if (Array.isArray(parent)) {
        if (key === "-") parent.push(op.value);
        else parent.splice(Number(key), 0, op.value);
      } else {
        parent[key] = op.value;
      }
    } else if (op.op === "remove") {
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    } else if (op.op === "replace") {
      parent[Array.isArray(parent) ? Number(key) : key] = op.value;
    } else if (op.op === "copy") {
      const val = JSON.parse(JSON.stringify(getAt(doc, splitPointer(op.from ?? ""))));
      parent[Array.isArray(parent) ? Number(key) : key] = val;
    } else if (op.op === "test") {
      const got = JSON.stringify(parent[Array.isArray(parent) ? Number(key) : key]);
      if (got !== JSON.stringify(op.value)) throw new Error("JSON Patch test failed");
    }
  }
  return doc;
}

const base = {
  runtime: "exocomp",
  caps: "none",
  targets: ["wasm", "llvm"],
  limits: { fuel: 100000, memMb: 4 },
};
const patched = applyPatch(base, [
  { op: "test", path: "/caps", value: "none" },
  { op: "replace", path: "/limits/fuel", value: 250000 },
  { op: "add", path: "/targets/-", value: "simd" },
  { op: "copy", from: "/limits/memMb", path: "/limits/maxMemMb" },
  { op: "remove", path: "/limits/memMb" },
]);
return patched;
