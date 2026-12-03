// 47. Distributed Resilience Circuit Breaker State Machine (CLOSED / OPEN / HALF_OPEN)
enum BreakerState {
  CLOSED = "CLOSED",
  OPEN = "OPEN",
  HALF_OPEN = "HALF_OPEN",
}

class CircuitBreaker {
  private state: BreakerState = BreakerState.CLOSED;
  private failures = 0;
  private openedAt = 0;
  private halfOpenSuccesses = 0;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenGoal: number;

  constructor(failureThreshold: number, cooldownMs: number, halfOpenGoal: number) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.halfOpenGoal = halfOpenGoal;
  }

  getState(nowMs: number): BreakerState {
    if (this.state === BreakerState.OPEN && nowMs - this.openedAt >= this.cooldownMs) {
      this.state = BreakerState.HALF_OPEN;
      this.halfOpenSuccesses = 0;
    }
    return this.state;
  }

  call<T>(nowMs: number, op: () => T): { ok: boolean; state: BreakerState; value?: T; reason?: string } {
    const st = this.getState(nowMs);
    if (st === BreakerState.OPEN) {
      return { ok: false, state: st, reason: "circuit_open" };
    }
    try {
      const value = op();
      if (this.state === BreakerState.HALF_OPEN) {
        this.halfOpenSuccesses++;
        if (this.halfOpenSuccesses >= this.halfOpenGoal) {
          this.state = BreakerState.CLOSED;
          this.failures = 0;
        }
      } else {
        this.failures = 0;
      }
      return { ok: true, state: this.state, value };
    } catch (e) {
      this.failures++;
      if (this.state === BreakerState.HALF_OPEN || this.failures >= this.failureThreshold) {
        this.state = BreakerState.OPEN;
        this.openedAt = nowMs;
      }
      return { ok: false, state: this.state, reason: (e as Error).message };
    }
  }
}

const cb = new CircuitBreaker(2, 1000, 2);
const fail = (): number => { throw new Error("timeout"); };
const ok = (): number => 200;

const log = [
  cb.call(0, ok).state,
  cb.call(100, fail).state,
  cb.call(200, fail).state,
  cb.call(500, ok).reason,
  cb.call(1300, ok).state,
  cb.call(1400, ok).state,
];
return { log, finalState: cb.getState(1500) };
