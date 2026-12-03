/**
 * Exocomp Quickstart 2: Phase 5 WASM 128-bit SIMD AI Embedding Search (1536-d L2 Distance)
 *
 * Run: node examples/simd-vector-search.ts
 */
import { createExocompSandbox } from "../src/sdk.ts";

const sandbox = await createExocompSandbox();
try {
  const kernelTs = `
    function l2Dist(a: Float32Array, b: Float32Array, n: number): number {
      let s: number = 0;
      for (let i: number = 0; i < n; i++) {
        s += (a[i] - b[i]) * (a[i] - b[i]);
      }
      return s;
    }
  `;

  const wasm = await sandbox.instantiateWasmAot(kernelTs);
  const dim = 1536;
  const query = new Float32Array(dim);
  const docA = new Float32Array(dim);
  const docB = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    query[i] = (i % 7) * 0.125;
    docA[i] = query[i] + 0.5;
    docB[i] = query[i] + 0.125;
  }

  const qBuf = wasm.allocFloat32(query);
  const aBuf = wasm.allocFloat32(docA);
  const bBuf = wasm.allocFloat32(docB);

  const distA = wasm.exports.l2Dist!(qBuf.ptr, aBuf.ptr, dim);
  const distB = wasm.exports.l2Dist!(qBuf.ptr, bBuf.ptr, dim);

  console.log(
    JSON.stringify({
      simd: wasm.exported[0]?.simd ?? false,
      wasmBytes: wasm.wasmBytes.length,
      nearest: distB < distA ? "docB" : "docA",
      distA,
      distB,
    }),
  );
} finally {
  sandbox.close();
}
