// 36. Huffman tree construction + Uint8Array bitstream roundtrip
interface HNode {
  freq: number;
  ch: number; // -1 for internal
  left: HNode | null;
  right: HNode | null;
}

function buildHuffman(input: string): { root: HNode; codes: Map<number, string> } {
  const freqs = new Map<number, number>();
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    freqs.set(c, (freqs.get(c) ?? 0) + 1);
  }
  const nodes: HNode[] = [];
  for (const [ch, freq] of freqs) {
    nodes.push({ freq, ch, left: null, right: null });
  }
  const cmp = (a: HNode, b: HNode): number => (a.freq !== b.freq ? a.freq - b.freq : a.ch - b.ch);
  while (nodes.length > 1) {
    nodes.sort(cmp);
    const left = nodes.shift()!;
    const right = nodes.shift()!;
    nodes.push({ freq: left.freq + right.freq, ch: -1, left, right });
  }
  const root = nodes[0];
  const codes = new Map<number, string>();
  const walk = (n: HNode, prefix: string): void => {
    if (n.ch >= 0) {
      codes.set(n.ch, prefix || "0");
      return;
    }
    if (n.left) walk(n.left, prefix + "0");
    if (n.right) walk(n.right, prefix + "1");
  };
  walk(root, "");
  return { root, codes };
}

const msg = "abracadabra-exocomp-code-mode-abracadabra";
const { root, codes } = buildHuffman(msg);
let bitStr = "";
for (let i = 0; i < msg.length; i++) bitStr += codes.get(msg.charCodeAt(i))!;

const packed = new Uint8Array(Math.ceil(bitStr.length / 8));
for (let i = 0; i < bitStr.length; i++) {
  if (bitStr.charCodeAt(i) === 49) {
    packed[i >> 3] |= 1 << (7 - (i & 7));
  }
}

let decoded = "";
let cur: HNode = root;
for (let i = 0; i < bitStr.length; i++) {
  const bit = (packed[i >> 3] >> (7 - (i & 7))) & 1;
  cur = bit === 0 ? cur.left! : cur.right!;
  if (cur.ch >= 0) {
    decoded += String.fromCharCode(cur.ch);
    cur = root;
  }
}

return {
  roundtrip: decoded === msg,
  origBytes: msg.length,
  packedBytes: packed.length,
  bits: bitStr.length,
};
