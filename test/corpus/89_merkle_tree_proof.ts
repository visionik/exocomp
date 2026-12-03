// 89. Binary Merkle Tree Builder & Inclusion Proof Verifier
function hashStr(s: string): number {
  let h: number = 2166136261;
  for (let i: number = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hashPair(left: number, right: number): number {
  return hashStr(`${left}:${right}`);
}

interface ProofStep {
  sibling: number;
  isRight: boolean;
}

function buildMerkleLevels(leaves: string[]): number[][] {
  const levels: number[][] = [];
  let cur: number[] = leaves.map((s: string): number => hashStr(`leaf:${s}`));
  levels.push(cur);
  while (cur.length > 1) {
    const next: number[] = [];
    for (let i: number = 0; i < cur.length; i += 2) {
      const l: number = cur[i];
      const r: number = i + 1 < cur.length ? cur[i + 1] : l;
      next.push(hashPair(l, r));
    }
    levels.push(next);
    cur = next;
  }
  return levels;
}

function getProof(levels: number[][], index: number): ProofStep[] {
  const proof: ProofStep[] = [];
  let idx: number = index;
  for (let lv: number = 0; lv < levels.length - 1; lv++) {
    const row: number[] = levels[lv];
    const isRightNode: boolean = (idx % 2) === 1;
    const sibIdx: number = isRightNode ? idx - 1 : (idx + 1 < row.length ? idx + 1 : idx);
    proof.push({ sibling: row[sibIdx], isRight: !isRightNode });
    idx = Math.floor(idx / 2);
  }
  return proof;
}

function verifyProof(leaf: string, proof: ProofStep[], root: number): boolean {
  let cur: number = hashStr(`leaf:${leaf}`);
  for (const step of proof) {
    cur = step.isRight ? hashPair(cur, step.sibling) : hashPair(step.sibling, cur);
  }
  return cur === root;
}

const txns: string[] = ["tx-0", "tx-1", "tx-2", "tx-3", "tx-4", "tx-5"];
const levels: number[][] = buildMerkleLevels(txns);
const root: number = levels[levels.length - 1][0];
const p3: ProofStep[] = getProof(levels, 3);
const valid3: boolean = verifyProof("tx-3", p3, root);
const forged3: boolean = verifyProof("tx-9", p3, root);
return `root=${root}:depth=${levels.length}:v=${valid3}:f=${forged3}`;
