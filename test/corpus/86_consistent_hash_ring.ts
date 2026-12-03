// 86. Consistent Hash Ring with Virtual Nodes & Deterministic FNV-1a Routing
interface RingNode {
  hash: number;
  node: string;
}

function fnv1a32(s: string): number {
  let h: number = 2166136261;
  for (let i: number = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

class ConsistentHashRing {
  private ring: RingNode[] = [];
  private replicas: number;

  constructor(replicas: number) {
    this.replicas = replicas;
  }

  addNode(node: string): void {
    for (let i: number = 0; i < this.replicas; i++) {
      this.ring.push({ hash: fnv1a32(`${node}#${i}`), node });
    }
    this.ring.sort((a: RingNode, b: RingNode): number => a.hash - b.hash);
  }

  getNode(key: string): string {
    const h: number = fnv1a32(key);
    let lo: number = 0;
    let hi: number = this.ring.length;
    while (lo < hi) {
      const mid: number = (lo + hi) >>> 1;
      if (this.ring[mid].hash < h) lo = mid + 1;
      else hi = mid;
    }
    return this.ring[lo % this.ring.length].node;
  }
}

const ring = new ConsistentHashRing(8);
ring.addNode("shard-a");
ring.addNode("shard-b");
ring.addNode("shard-c");

const counts: Record<string, number> = { "shard-a": 0, "shard-b": 0, "shard-c": 0 };
const keys: string[] = [];
for (let i: number = 0; i < 60; i++) keys.push(`user:${i}`);
const beforeMap: string[] = keys.map((k: string): string => {
  const n: string = ring.getNode(k);
  counts[n] += 1;
  return n;
});

ring.addNode("shard-d");
let moved: number = 0;
for (let i: number = 0; i < keys.length; i++) {
  if (ring.getNode(keys[i]) !== beforeMap[i]) moved += 1;
}

return `a=${counts["shard-a"]}:b=${counts["shard-b"]}:c=${counts["shard-c"]}:moved=${moved}`;
