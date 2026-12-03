// 48. Streaming Heavy-Hitter Count-Min Sketch (Int32Array + Math.imul hashes)
class CountMinSketch {
  private readonly width: number;
  private readonly depth: number;
  private readonly table: Int32Array;
  private readonly seeds: number[];

  constructor(width: number, seeds: number[]) {
    this.width = width;
    this.depth = seeds.length;
    this.seeds = seeds;
    this.table = new Int32Array(width * seeds.length);
  }

  private hash(key: string, seed: number): number {
    let h = seed | 0;
    for (let i = 0; i < key.length; i++) {
      h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    }
    return ((h ^ (h >>> 16)) >>> 0) % this.width;
  }

  add(key: string, count = 1): void {
    for (let r = 0; r < this.depth; r++) {
      const idx = r * this.width + this.hash(key, this.seeds[r]!);
      this.table[idx] = this.table[idx]! + count;
    }
  }

  estimate(key: string): number {
    let best = 2147483647;
    for (let r = 0; r < this.depth; r++) {
      const v = this.table[r * this.width + this.hash(key, this.seeds[r]!)]!;
      if (v < best) best = v;
    }
    return best;
  }
}

const cms = new CountMinSketch(64, [0x811c9dc5 | 0, 0x9e3779b1 | 0, 0x85ebca6b | 0]);
for (let i = 0; i < 40; i++) cms.add("GET /api/search");
for (let i = 0; i < 15; i++) cms.add("POST /api/eval");
for (let i = 0; i < 3; i++) cms.add("GET /health");
for (let i = 0; i < 20; i++) cms.add(`noise_${i}`);

return {
  search: cms.estimate("GET /api/search"),
  evalCount: cms.estimate("POST /api/eval"),
  health: cms.estimate("GET /health"),
  unseen: cms.estimate("DELETE /never"),
};
