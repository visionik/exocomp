// 74. Knuth-Morris-Pratt (KMP) Prefix Function & All-Occurrences Substring Search
function buildLps(pattern: string): number[] {
  const n: number = pattern.length;
  const lps: number[] = [];
  for (let i: number = 0; i < n; i++) lps.push(0);
  let len: number = 0;
  let i: number = 1;
  while (i < n) {
    if (pattern[i] === pattern[len]) {
      len += 1;
      lps[i] = len;
      i += 1;
    } else if (len > 0) {
      len = lps[len - 1];
    } else {
      lps[i] = 0;
      i += 1;
    }
  }
  return lps;
}

function kmpSearch(text: string, pattern: string): number[] {
  const matches: number[] = [];
  if (pattern.length === 0) return matches;
  const lps: number[] = buildLps(pattern);
  let i: number = 0;
  let j: number = 0;
  while (i < text.length) {
    if (text[i] === pattern[j]) {
      i += 1;
      j += 1;
      if (j === pattern.length) {
        matches.push(i - j);
        j = lps[j - 1];
      }
    } else if (j > 0) {
      j = lps[j - 1];
    } else {
      i += 1;
    }
  }
  return matches;
}

const m1: number[] = kmpSearch("ababcabcabababdababcab", "ababcab");
const m2: number[] = kmpSearch("aaaaaaaaa", "aaa");
return `${m1.join(",")}|${m2.join(",")}`;
