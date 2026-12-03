// 88. Multi-Tenant Token-Bucket Rate Limiter Simulation
interface BucketState {
  tokens: number;
  lastMs: number;
}

class TokenBucketLimiter {
  private capacity: number;
  private refillPerSec: number;
  private buckets: Record<string, BucketState> = {};

  constructor(capacity: number, refillPerSec: number) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
  }

  allow(tenant: string, nowMs: number, cost: number): boolean {
    let b: BucketState | undefined = this.buckets[tenant];
    if (!b) {
      b = { tokens: this.capacity, lastMs: nowMs };
      this.buckets[tenant] = b;
    } else if (nowMs > b.lastMs) {
      const elapsedSec: number = (nowMs - b.lastMs) / 1000;
      b.tokens = Math.min(this.capacity, b.tokens + elapsedSec * this.refillPerSec);
      b.lastMs = nowMs;
    }
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return true;
    }
    return false;
  }
}

interface Req {
  tenant: string;
  t: number;
  cost: number;
}

const limiter = new TokenBucketLimiter(10, 5);
const traffic: Req[] = [
  { tenant: "t1", t: 0, cost: 4 },
  { tenant: "t1", t: 100, cost: 4 },
  { tenant: "t1", t: 200, cost: 4 },
  { tenant: "t1", t: 600, cost: 4 },
  { tenant: "t2", t: 600, cost: 10 },
  { tenant: "t2", t: 700, cost: 2 },
  { tenant: "t2", t: 1200, cost: 2 },
  { tenant: "t1", t: 2000, cost: 8 },
];

let allowed: number = 0;
let denied: number = 0;
const flags: string[] = [];
for (const r of traffic) {
  const ok: boolean = limiter.allow(r.tenant, r.t, r.cost);
  if (ok) allowed += 1;
  else denied += 1;
  flags.push(ok ? "1" : "0");
}
return `ok=${allowed}:deny=${denied}:seq=${flags.join("")}`;
