// 09: O(1) LRU Cache built on insertion-order Map
class LruCache<K, V> {
  cap: number;
  map: Map<K, V>;
  hits: number;
  misses: number;
  evictions: number;

  constructor(cap: number) {
    this.cap = cap;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    const val = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  put(key: K, val: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.cap) {
      let oldest: any = undefined;
      let gotFirst = false;
      this.map.forEach((_v, k) => {
        if (!gotFirst) {
          oldest = k;
          gotFirst = true;
        }
      });
      if (gotFirst) {
        this.map.delete(oldest);
        this.evictions += 1;
      }
    }
    this.map.set(key, val);
  }

  keys(): K[] {
    const out: K[] = [];
    this.map.forEach((_v, k) => out.push(k));
    return out;
  }
}

const lru = new LruCache<string, number>(3);
lru.put("a", 1);
lru.put("b", 2);
lru.put("c", 3);
const va = lru.get("a"); // refreshes 'a'; order: b, c, a
lru.put("d", 4);         // evicts 'b'; order: c, a, d
const vb = lru.get("b"); // miss
lru.put("e", 5);         // evicts 'c'; order: a, d, e

return {
  va,
  vbDefined: vb !== undefined,
  keys: lru.keys(),
  hits: lru.hits,
  misses: lru.misses,
  evictions: lru.evictions,
};
