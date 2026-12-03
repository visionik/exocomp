// Real-world TS Corpus #56: Merkle Tree Builder & Inclusion Proof Verifier
function hash32Hex(input: string): string {
  let h1 = 2166136261;
  let h2 = 33554467;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 2246822519) >>> 0;
  }
  const a = (h1 >>> 0).toString(16).padStart(8, "0");
  const b = (h2 >>> 0).toString(16).padStart(8, "0");
  return a + b;
}

interface ProofStep {
  sibling: string;
  side: "L" | "R";
}

function buildLevels(leaves: string[]): string[][] {
  const levels: string[][] = [leaves.map((x) => hash32Hex("leaf:" + x))];
  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const next: string[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      const left = prev[i];
      const right = i + 1 < prev.length ? prev[i + 1] : left;
      next.push(hash32Hex("node:" + left + ":" + right));
    }
    levels.push(next);
  }
  return levels;
}

function getProof(levels: string[][], leafIdx: number): ProofStep[] {
  const proof: ProofStep[] = [];
  let idx = leafIdx;
  for (let lvl = 0; lvl < levels.length - 1; lvl++) {
    const row = levels[lvl];
    const isRight = (idx & 1) === 1;
    const sibIdx = isRight ? idx - 1 : (idx + 1 < row.length ? idx + 1 : idx);
    proof.push({ sibling: row[sibIdx], side: isRight ? "L" : "R" });
    idx = idx >>> 1;
  }
  return proof;
}

function verifyProof(leaf: string, proof: ProofStep[], expectedRoot: string): boolean {
  let cur = hash32Hex("leaf:" + leaf);
  for (const step of proof) {
    cur = step.side === "L"
      ? hash32Hex("node:" + step.sibling + ":" + cur)
      : hash32Hex("node:" + cur + ":" + step.sibling);
  }
  return cur === expectedRoot;
}

const txns = ["tx-100", "tx-200", "tx-300", "tx-400", "tx-500"];
const levels = buildLevels(txns);
const root = levels[levels.length - 1][0];
const validAll = txns.every((t, i) => verifyProof(t, getProof(levels, i), root));
const tamperRejected = !verifyProof("tx-999", getProof(levels, 2), root);
return { rootLen: root.length, depth: levels.length, validAll, tamperRejected };
