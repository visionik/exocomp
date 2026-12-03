// Real-world TypeScript Corpus #66: Huffman frequency tree & prefix code compression stats
interface HNode {
  ch: string | null;
  freq: number;
  id: number;
  left: HNode | null;
  right: HNode | null;
}

function buildHuffman(text: string): { codes: Record<string, string>; totalBits: number; rawBits: number } {
  const counts = new Map<string, number>();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const nodes: HNode[] = [];
  let nextId = 0;
  const sortedKeys = Array.from(counts.keys()).sort();
  for (const ch of sortedKeys) {
    nodes.push({ ch, freq: counts.get(ch)!, id: nextId++, left: null, right: null });
  }
  while (nodes.length > 1) {
    nodes.sort((a, b) => (a.freq !== b.freq ? a.freq - b.freq : a.id - b.id));
    const a = nodes.shift()!;
    const b = nodes.shift()!;
    nodes.push({ ch: null, freq: a.freq + b.freq, id: nextId++, left: a, right: b });
  }
  const codes: Record<string, string> = {};
  function walk(node: HNode | null, prefix: string): void {
    if (!node) return;
    if (node.ch !== null) {
      codes[node.ch] = prefix.length > 0 ? prefix : "0";
      return;
    }
    walk(node.left, prefix + "0");
    walk(node.right, prefix + "1");
  }
  if (nodes.length === 1) walk(nodes[0], "");
  let totalBits = 0;
  for (let i = 0; i < text.length; i++) {
    totalBits += codes[text[i]].length;
  }
  return { codes, totalBits, rawBits: text.length * 8 };
}

const msg = "aaaaabbbbcccddefffffggggghhhhhiiijj";
const h = buildHuffman(msg);
return {
  symbols: Object.keys(h.codes).length,
  totalBits: h.totalBits,
  rawBits: h.rawBits,
  compressed: h.totalBits < h.rawBits,
  lenA: h.codes["a"].length,
  lenE: h.codes["e"].length,
};
