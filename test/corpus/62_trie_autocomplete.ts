// Real-world TypeScript Corpus #62: Prefix Trie with frequency-ranked Top-K autocomplete
interface TrieNode {
  children: Map<string, TrieNode>;
  word: string | null;
  weight: number;
}

interface Suggestion {
  word: string;
  weight: number;
}

class AutocompleteTrie {
  private root: TrieNode;

  constructor() {
    this.root = { children: new Map(), word: null, weight: 0 };
  }

  insert(word: string, weight: number): void {
    let cur = this.root;
    for (let i = 0; i < word.length; i++) {
      const ch = word[i];
      let next = cur.children.get(ch);
      if (!next) {
        next = { children: new Map(), word: null, weight: 0 };
        cur.children.set(ch, next);
      }
      cur = next;
    }
    cur.word = word;
    cur.weight += weight;
  }

  private collect(node: TrieNode, out: Suggestion[]): void {
    if (node.word !== null) {
      out.push({ word: node.word, weight: node.weight });
    }
    for (const child of node.children.values()) {
      this.collect(child, out);
    }
  }

  suggest(prefix: string, k: number): string[] {
    let cur: TrieNode | undefined = this.root;
    for (let i = 0; i < prefix.length; i++) {
      cur = cur.children.get(prefix[i]);
      if (!cur) return [];
    }
    const found: Suggestion[] = [];
    this.collect(cur, found);
    found.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
    return found.slice(0, k).map((s) => s.word);
  }
}

const trie = new AutocompleteTrie();
const entries: [string, number][] = [
  ["exocomp", 95],
  ["execute", 40],
  ["explain", 75],
  ["export", 30],
  ["eval", 5],
  ["evalHybrid", 85],
  ["sandbox", 60],
  ["snapshot", 80],
  ["simd", 90],
];
for (const [w, wt] of entries) trie.insert(w, wt);
trie.insert("explain", 25); // boosts explain to 100

return {
  ex: trie.suggest("ex", 3),
  s: trie.suggest("s", 3),
  ev: trie.suggest("ev", 2),
  miss: trie.suggest("zzz", 3).length,
};
