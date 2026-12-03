// 93. Multi-Hash Bloom Filter over Uint32Array Bitset
class BloomFilter {
  private bits: Uint32Array;
  private numBits: number;

  constructor(numBits: number) {
    this.numBits = numBits;
    this.bits = new Uint32Array(Math.ceil(numBits / 32));
  }

  private hash(s: string, seed: number): number {
    let h: number = (2166136261 ^ seed) >>> 0;
    for (let i: number = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h % this.numBits;
  }

  add(key: string): void {
    const seeds: number[] = [0x11, 0x37, 0x9b];
    for (const seed of seeds) {
      const idx: number = this.hash(key, seed);
      this.bits[idx >>> 5] |= 1 << (idx & 31);
    }
  }

  mightContain(key: string): boolean {
    const seeds: number[] = [0x11, 0x37, 0x9b];
    for (const seed of seeds) {
      const idx: number = this.hash(key, seed);
      if ((this.bits[idx >>> 5] & (1 << (idx & 31))) === 0) return false;
    }
    return true;
  }
}

const bf = new BloomFilter(512);
const present: string[] = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
for (const k of present) bf.add(k);

let hits: number = 0;
for (const k of present) {
  if (bf.mightContain(k)) hits += 1;
}
const absent: string[] = ["omega", "sigma", "kappa", "lambda", "mu", "nu", "xi", "omicron"];
let fp: number = 0;
for (const k of absent) {
  if (bf.mightContain(k)) fp += 1;
}
return `hits=${hits}/${present.length}:fp=${fp}`;
