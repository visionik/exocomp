// 73. Double-Hashing Bloom Filter (FNV-1a + DJB2 over Uint32Array)
class BloomFilter {
  bits: Uint32Array;
  m: number;
  k: number;

  constructor(mBits: number, kHashes: number) {
    this.m = mBits;
    this.k = kHashes;
    this.bits = new Uint32Array((mBits + 31) >>> 5);
  }

  private fnv1a(s: string): number {
    let h: number = 2166136261;
    for (let i: number = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  private djb2(s: string): number {
    let h: number = 5381;
    for (let i: number = 0; i < s.length; i++) {
      h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
    }
    return (h | 1) >>> 0;
  }

  add(item: string): void {
    const h1: number = this.fnv1a(item);
    const h2: number = this.djb2(item);
    for (let i: number = 0; i < this.k; i++) {
      const bit: number = ((h1 + Math.imul(i, h2)) >>> 0) % this.m;
      this.bits[bit >>> 5] |= 1 << (bit & 31);
    }
  }

  has(item: string): boolean {
    const h1: number = this.fnv1a(item);
    const h2: number = this.djb2(item);
    for (let i: number = 0; i < this.k; i++) {
      const bit: number = ((h1 + Math.imul(i, h2)) >>> 0) % this.m;
      if ((this.bits[bit >>> 5] & (1 << (bit & 31))) === 0) return false;
    }
    return true;
  }
}

const bf = new BloomFilter(512, 4);
const keys: string[] = ["alpha", "beta", "gamma", "delta", "exocomp", "verin", "wasm"];
for (const k of keys) bf.add(k);
let hits: number = 0;
for (const k of keys) if (bf.has(k)) hits += 1;
const probeMisses: string[] = ["omega", "zeta", "theta", "not-in-set", "missing-key"];
let falsePos: number = 0;
for (const p of probeMisses) if (bf.has(p)) falsePos += 1;
return `${hits}/${keys.length}:fp=${falsePos}`;
