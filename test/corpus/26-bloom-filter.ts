// 26: Bitset Bloom Filter backed by Uint32Array with double FNV/djb2 hashing
class BloomFilter {
  bits: Uint32Array;
  sizeBits: number;

  constructor(words: number) {
    this.bits = new Uint32Array(words);
    this.sizeBits = words * 32;
  }

  hash1(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h = (h ^ s.charCodeAt(i)) >>> 0;
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h % this.sizeBits;
  }

  hash2(s: string): number {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    }
    return h % this.sizeBits;
  }

  setBit(b: number): void {
    const w = b >>> 5;
    this.bits[w] = (this.bits[w] | (1 << (b & 31))) >>> 0;
  }

  getBit(b: number): boolean {
    const w = b >>> 5;
    return ((this.bits[w] >>> (b & 31)) & 1) === 1;
  }

  add(s: string): void {
    const h1 = this.hash1(s);
    const h2 = this.hash2(s);
    this.setBit(h1);
    this.setBit(h2);
    this.setBit((h1 + h2) % this.sizeBits);
  }

  mightContain(s: string): boolean {
    const h1 = this.hash1(s);
    const h2 = this.hash2(s);
    return this.getBit(h1) && this.getBit(h2) && this.getBit((h1 + h2) % this.sizeBits);
  }
}

const bf = new BloomFilter(16); // 512 bits
const added = ["apple", "banana", "cherry", "date", "elderberry"];
for (let i = 0; i < added.length; i++) bf.add(added[i]);

const allPresent = added.every((w) => bf.mightContain(w));
const absentCheck = bf.mightContain("definitely-not-in-bloom-filter-xyz");
return { allPresent, absentCheck };
