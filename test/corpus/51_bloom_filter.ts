// Real-world TS Corpus #51: Double-Hashed Bloom Filter over Uint8Array
class BloomFilter {
  private readonly bits: Uint8Array;
  private readonly mBits: number;
  private readonly kHashes: number;

  constructor(byteSize: number, kHashes: number) {
    this.bits = new Uint8Array(byteSize);
    this.mBits = byteSize * 8;
    this.kHashes = kHashes;
  }

  private hash1(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  private hash2(s: string): number {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
      h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
    }
    return (h | 1) >>> 0;
  }

  add(item: string): void {
    const h1 = this.hash1(item);
    const h2 = this.hash2(item);
    for (let i = 0; i < this.kHashes; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % this.mBits;
      this.bits[bit >>> 3] |= 1 << (bit & 7);
    }
  }

  mightContain(item: string): boolean {
    const h1 = this.hash1(item);
    const h2 = this.hash2(item);
    for (let i = 0; i < this.kHashes; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % this.mBits;
      if ((this.bits[bit >>> 3] & (1 << (bit & 7))) === 0) return false;
    }
    return true;
  }

  popcount(): number {
    let count = 0;
    for (let i = 0; i < this.bits.length; i++) {
      let b = this.bits[i];
      while (b !== 0) {
        b &= b - 1;
        count++;
      }
    }
    return count;
  }
}

const bf = new BloomFilter(64, 4);
const inserted = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
for (const w of inserted) bf.add(w);
const allFound = inserted.every((w) => bf.mightContain(w));
const absent = ["omega", "sigma", "kappa", "lambda", "mu", "nu"];
const falsePos = absent.filter((w) => bf.mightContain(w)).length;
return { allFound, falsePos, bitsSet: bf.popcount() };
