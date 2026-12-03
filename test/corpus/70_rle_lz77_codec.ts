// Real-world TypeScript Corpus #70: Sliding-window LZ77-style compressor & lossless decoder
interface LzToken {
  dist: number;
  len: number;
  next: string;
}

function lz77Compress(input: string, winSize: number, maxLen: number): LzToken[] {
  const tokens: LzToken[] = [];
  let i = 0;
  while (i < input.length) {
    let bestDist = 0;
    let bestLen = 0;
    const start = Math.max(0, i - winSize);
    for (let j = start; j < i; j++) {
      let len = 0;
      while (len < maxLen && i + len < input.length && input[j + len] === input[i + len]) {
        len++;
      }
      if (len > bestLen) {
        bestLen = len;
        bestDist = i - j;
      }
    }
    const nextChar = i + bestLen < input.length ? input[i + bestLen] : "";
    tokens.push({ dist: bestDist, len: bestLen, next: nextChar });
    i += bestLen + (nextChar.length > 0 ? 1 : 0);
  }
  return tokens;
}

function lz77Decompress(tokens: LzToken[]): string {
  let out = "";
  for (const t of tokens) {
    if (t.dist > 0 && t.len > 0) {
      const start = out.length - t.dist;
      for (let k = 0; k < t.len; k++) {
        out += out[start + k];
      }
    }
    if (t.next.length > 0) out += t.next;
  }
  return out;
}

const payload = "exocomp-wasm-simd-exocomp-wasm-simd-exocomp-llvm-aot-exocomp-wasm-simd!";
const compressed = lz77Compress(payload, 48, 24);
const restored = lz77Decompress(compressed);
return {
  origLen: payload.length,
  tokenCount: compressed.length,
  roundTripOk: restored === payload,
  savedTokens: compressed.length < payload.length,
};
