// Real-world TypeScript Corpus #61: RFC 4648 Base64url encoder & decoder round-trip
const ALPHABET: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeBase64Url(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    bytes.push(input.charCodeAt(i) & 0xff);
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += ALPHABET[(triple >> 18) & 63];
    out += ALPHABET[(triple >> 12) & 63];
    if (has1) out += ALPHABET[(triple >> 6) & 63];
    if (has2) out += ALPHABET[triple & 63];
  }
  return out;
}

function decodeBase64Url(encoded: string): string {
  const rev = new Map<string, number>();
  for (let i = 0; i < ALPHABET.length; i++) rev.set(ALPHABET[i], i);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = rev.get(encoded[i]) ?? 0;
    const c1 = rev.get(encoded[i + 1]) ?? 0;
    const has2 = i + 2 < encoded.length;
    const has3 = i + 3 < encoded.length;
    const c2 = has2 ? (rev.get(encoded[i + 2]) ?? 0) : 0;
    const c3 = has3 ? (rev.get(encoded[i + 3]) ?? 0) : 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    bytes.push((triple >> 16) & 0xff);
    if (has2) bytes.push((triple >> 8) & 0xff);
    if (has3) bytes.push(triple & 0xff);
  }
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

const samples: string[] = [
  "",
  "a",
  "ab",
  "abc",
  '{"sub":"agent-42","caps":"none","iat":1733200000}',
  "Exocomp: zero-capability TypeScript sandbox? Yes+100%!",
];
const encoded = samples.map((s) => encodeBase64Url(s));
const roundTripOk = samples.every((s, idx) => decodeBase64Url(encoded[idx]) === s);
return { count: samples.length, roundTripOk, jwtSample: encoded[4] };
