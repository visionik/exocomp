// 96. Knuth-Morris-Pratt (KMP) Linear-Time Substring Matcher
function buildLps(pattern: string): number[] {
  const lps: number[] = new Array<number>(pattern.length).fill(0);
  let len: number = 0;
  let i: number = 1;
  while (i < pattern.length) {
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

function kmpSearchAll(text: string, pattern: string): number[] {
  const lps: number[] = buildLps(pattern);
  const matches: number[] = [];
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

const text: string = "ababcabcabababd-ababcabababd-ababd";
const m1: number[] = kmpSearchAll(text, "ababd");
const m2: number[] = kmpSearchAll("aaaaa", "aa");
return `m1=${m1.join(",")}:m2=${m2.join(",")}`;
