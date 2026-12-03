// 39. Multi-tenant Token Bucket Rate Limiter simulator
interface Bucket {
  tokens: number;
  lastMs: number;
}

class RateLimiter {
  private cap: number;
  private refillPerSec: number;
  private buckets: Map<string, Bucket>;

  constructor(capacity: number, refillPerSec: number) {
    this.cap = capacity;
    this.refillPerSec = refillPerSec;
    this.buckets = new Map();
  }

  allow(tenant: string, nowMs: number, cost: number = 1): boolean {
    let b = this.buckets.get(tenant);
    if (!b) {
      b = { tokens: this.cap, lastMs: nowMs };
      this.buckets.set(tenant, b);
    }
    const elapsedSec = Math.max(0, (nowMs - b.lastMs) / 1000);
    b.tokens = Math.min(this.cap, b.tokens + elapsedSec * this.refillPerSec);
    b.lastMs = nowMs;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return true;
    }
    return false;
  }

  remaining(tenant: string): number {
    const b = this.buckets.get(tenant);
    return b ? Math.floor(b.tokens * 100) / 100 : this.cap;
  }
}

const rl = new RateLimiter(5, 2); // burst 5, 2 req/sec
let okA = 0;
let denyA = 0;
const times = [0, 10, 20, 30, 40, 50, 60, 1000, 1010, 1020, 2500];
for (const t of times) {
  if (rl.allow("agent-a", t, 1)) okA++;
  else denyA++;
}
const okB = rl.allow("agent-b", 50, 3) && rl.allow("agent-b", 60, 2) && !rl.allow("agent-b", 70, 1);
return { okA, denyA, okB, remA: rl.remaining("agent-a"), remB: rl.remaining("agent-b") };
