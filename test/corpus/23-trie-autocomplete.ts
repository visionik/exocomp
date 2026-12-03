// 23: Prefix Trie with insert, exact search, and lexicographical autocomplete
interface TrieNode {
  children: any;
  isEnd: boolean;
}

function makeNode(): TrieNode {
  return { children: {}, isEnd: false };
}

class Trie {
  root: TrieNode;
  constructor() {
    this.root = makeNode();
  }
  insert(word: string): void {
    let cur = this.root;
    for (let i = 0; i < word.length; i++) {
      const ch = word[i];
      if (!cur.children[ch]) cur.children[ch] = makeNode();
      cur = cur.children[ch];
    }
    cur.isEnd = true;
  }
  has(word: string): boolean {
    let cur = this.root;
    for (let i = 0; i < word.length; i++) {
      const next = cur.children[word[i]];
      if (!next) return false;
      cur = next;
    }
    return cur.isEnd;
  }
  autocomplete(prefix: string): string[] {
    let cur = this.root;
    for (let i = 0; i < prefix.length; i++) {
      const next = cur.children[prefix[i]];
      if (!next) return [];
      cur = next;
    }
    const out: string[] = [];
    function dfs(node: TrieNode, path: string): void {
      if (node.isEnd) out.push(path);
      const ks = Object.keys(node.children).sort();
      for (let i = 0; i < ks.length; i++) {
        dfs(node.children[ks[i]], path + ks[i]);
      }
    }
    dfs(cur, prefix);
    return out;
  }
}

const trie = new Trie();
const words = ["exocomp", "execute", "example", "eval", "alpha", "algorithm"];
for (let i = 0; i < words.length; i++) trie.insert(words[i]);

return {
  hasExo: trie.has("exocomp"),
  hasEx: trie.has("ex"),
  exMatches: trie.autocomplete("ex"),
  alMatches: trie.autocomplete("al"),
};
