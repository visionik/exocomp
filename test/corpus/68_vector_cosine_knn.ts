// Real-world TypeScript Corpus #68: Vector Cosine Similarity k-NN Search (AI RAG index)
interface DocVec {
  id: string;
  vec: Float32Array;
}

function l2Norm(v: Float32Array): number {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s);
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  const denom = l2Norm(a) * l2Norm(b);
  return denom === 0 ? 0 : dot / denom;
}

function searchTopK(docs: DocVec[], query: Float32Array, k: number): { id: string; score: number }[] {
  const scored = docs.map((d) => ({
    id: d.id,
    score: Math.round(cosineSim(d.vec, query) * 10000) / 10000,
  }));
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : 1));
  return scored.slice(0, k);
}

const corpus: DocVec[] = [
  { id: "doc-simd", vec: new Float32Array([0.9, 0.3, 0.1, 0.0]) },
  { id: "doc-security", vec: new Float32Array([0.1, 0.9, 0.4, 0.2]) },
  { id: "doc-wasm", vec: new Float32Array([0.85, 0.35, 0.2, 0.1]) },
  { id: "doc-regex", vec: new Float32Array([0.0, 0.2, 0.95, 0.3]) },
  { id: "doc-mcp", vec: new Float32Array([0.2, 0.4, 0.3, 0.85]) },
];
const query = new Float32Array([0.88, 0.32, 0.15, 0.05]);
return { top3: searchTopK(corpus, query, 3) };
