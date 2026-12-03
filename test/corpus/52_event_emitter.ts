// Real-world TS Corpus #52: Typed Pub/Sub EventEmitter with on, once, off & wildcard
type Listener<T> = (payload: T, event: string) => void;

interface SubEntry {
  fn: Listener<any>;
  once: boolean;
}

class EventBus {
  private readonly subs: Map<string, SubEntry[]> = new Map();

  on(event: string, fn: Listener<any>): void {
    const list = this.subs.get(event) ?? [];
    list.push({ fn, once: false });
    this.subs.set(event, list);
  }

  once(event: string, fn: Listener<any>): void {
    const list = this.subs.get(event) ?? [];
    list.push({ fn, once: true });
    this.subs.set(event, list);
  }

  off(event: string, fn: Listener<any>): void {
    const list = this.subs.get(event);
    if (!list) return;
    this.subs.set(event, list.filter((e) => e.fn !== fn));
  }

  emit(event: string, payload: unknown): number {
    let delivered = 0;
    const keys = [event];
    const dot = event.indexOf(".");
    if (dot > 0) keys.push(event.slice(0, dot) + ".*");
    keys.push("*");

    for (const key of keys) {
      const list = this.subs.get(key);
      if (!list || list.length === 0) continue;
      const snapshot = list.slice();
      const remaining: SubEntry[] = [];
      for (const entry of snapshot) {
        entry.fn(payload, event);
        delivered++;
        if (!entry.once) remaining.push(entry);
      }
      this.subs.set(key, remaining);
    }
    return delivered;
  }
}

const bus = new EventBus();
const log: string[] = [];
const onUser = (p: any, ev: string) => log.push(`${ev}:${p.id}`);
bus.on("user.created", onUser);
bus.once("user.*", (p: any, ev: string) => log.push(`once:${ev}:${p.id}`));
bus.on("*", (_p: any, ev: string) => log.push(`any:${ev}`));

const d1 = bus.emit("user.created", { id: 1 });
const d2 = bus.emit("user.created", { id: 2 });
bus.off("user.created", onUser);
const d3 = bus.emit("user.created", { id: 3 });
return { d1, d2, d3, log };
