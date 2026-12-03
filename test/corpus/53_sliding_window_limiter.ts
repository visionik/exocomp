// Real-world TS Corpus #53: Token Bucket + Sliding-Window API Rate Limiter
interface RateDecision {
  allowed: boolean;
  remaining: number;
}

class SlidingWindowLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly hits: Map<string, number[]> = new Map();

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  check(key: string, nowMs: number): RateDecision {
    const cutoff = nowMs - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const active: number[] = [];
    for (let i = 0; i < prev.length; i++) {
      if (prev[i] > cutoff) active.push(prev[i]);
    }
    if (active.length >= this.limit) {
      this.hits.set(key, active);
      return { allowed: false, remaining: 0 };
    }
    active.push(nowMs);
    this.hits.set(key, active);
    return { allowed: true, remaining: this.limit - active.length };
  }
}

const limiter = new SlidingWindowLimiter(3, 1000);
const events: Array<[string, number]> = [
  ["u1", 100],
  ["u1", 200],
  ["u1", 300],
  ["u1", 400],  // denied
  ["u2", 450],  // allowed (different key)
  ["u1", 1150], // 100 expired -> allowed!
  ["u1", 1250], // 200 expired -> allowed!
  ["u1", 1260], // denied (300, 1150, 1250 active)
];

const results = events.map(([k, t]) => {
  const d = limiter.check(k, t);
  return `${k}@${t}:${d.allowed ? "OK" : "DENY"}(${d.remaining})`;
});
return results;
