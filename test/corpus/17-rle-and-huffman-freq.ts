// 17: Run-length encoder/decoder + character frequency histogram
function rleEncode(s: string): string {
  if (s.length === 0) return "";
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    let cnt = 1;
    while (i + cnt < s.length && s[i + cnt] === ch) cnt += 1;
    out += `${cnt}${ch}`;
    i += cnt;
  }
  return out;
}

function rleDecode(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    let numStr = "";
    while (i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
      numStr += s[i];
      i += 1;
    }
    const cnt = parseInt(numStr, 10);
    const ch = s[i];
    out += ch.repeat(cnt);
    i += 1;
  }
  return out;
}

const raw = "AAAAABBBCCDAAWWWWWWWW";
const encoded = rleEncode(raw);
const decoded = rleDecode(encoded);
const freq = new Map();
for (let i = 0; i < raw.length; i++) {
  const c = raw[i];
  freq.set(c, (freq.get(c) ?? 0) + 1);
}

return { encoded, roundtrip: decoded === raw, countW: freq.get("W"), distinct: freq.size };
