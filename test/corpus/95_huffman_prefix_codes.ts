// 95. Huffman Prefix Tree Builder, Encoder & Bitstream Decoder
interface HuffNode {
  freq: number;
  ch: string;
  left?: HuffNode;
  right?: HuffNode;
}

function buildHuffman(text: string): HuffNode {
  const freq: Record<string, number> = {};
  for (let i: number = 0; i < text.length; i++) {
    const c: string = text[i];
    freq[c] = (freq[c] ?? 0) + 1;
  }
  const heap: HuffNode[] = Object.keys(freq)
    .sort()
    .map((ch: string): HuffNode => ({ freq: freq[ch], ch }));

  while (heap.length > 1) {
    heap.sort((a: HuffNode, b: HuffNode): number => (a.freq !== b.freq ? a.freq - b.freq : (a.ch < b.ch ? -1 : 1)));
    const a: HuffNode = heap.shift() as HuffNode;
    const b: HuffNode = heap.shift() as HuffNode;
    heap.push({ freq: a.freq + b.freq, ch: a.ch + b.ch, left: a, right: b });
  }
  return heap[0];
}

function buildCodes(node: HuffNode, prefix: string, out: Record<string, string>): void {
  if (!node.left && !node.right) {
    out[node.ch] = prefix.length > 0 ? prefix : "0";
    return;
  }
  if (node.left) buildCodes(node.left, prefix + "0", out);
  if (node.right) buildCodes(node.right, prefix + "1", out);
}

function decodeBits(root: HuffNode, bits: string): string {
  let out: string = "";
  let cur: HuffNode = root;
  for (let i: number = 0; i < bits.length; i++) {
    cur = bits[i] === "0" ? (cur.left as HuffNode) : (cur.right as HuffNode);
    if (!cur.left && !cur.right) {
      out += cur.ch;
      cur = root;
    }
  }
  return out;
}

const msg: string = "abracadabra-exocomp-abracadabra";
const root: HuffNode = buildHuffman(msg);
const codes: Record<string, string> = {};
buildCodes(root, "", codes);
let encoded: string = "";
for (let i: number = 0; i < msg.length; i++) encoded += codes[msg[i]];
const decoded: string = decodeBits(root, encoded);
return `match=${decoded === msg}:bits=${encoded.length}:raw=${msg.length * 8}`;
