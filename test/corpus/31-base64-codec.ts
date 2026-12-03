// 31: Pure-TypeScript RFC-4648 Base64 encoder & decoder over Uint8Array + TextEncoder/Decoder
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64Encode(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const tri = (b0 << 16) | (b1 << 8) | b2;
    out += ALPHABET[(tri >>> 18) & 63];
    out += ALPHABET[(tri >>> 12) & 63];
    out += has1 ? ALPHABET[(tri >>> 6) & 63] : "=";
    out += has2 ? ALPHABET[tri & 63] : "=";
  }
  return out;
}

function base64Decode(b64: string): string {
  const out: number[] = [];
  for (let i = 0; i < b64.length; i += 4) {
    const c0 = ALPHABET.indexOf(b64[i]);
    const c1 = ALPHABET.indexOf(b64[i + 1]);
    const c2 = b64[i + 2] === "=" ? -1 : ALPHABET.indexOf(b64[i + 2]);
    const c3 = b64[i + 3] === "=" ? -1 : ALPHABET.indexOf(b64[i + 3]);
    const tri = (c0 << 18) | (c1 << 12) | ((c2 < 0 ? 0 : c2) << 6) | (c3 < 0 ? 0 : c3);
    out.push((tri >>> 16) & 255);
    if (c2 >= 0) out.push((tri >>> 8) & 255);
    if (c3 >= 0) out.push(tri & 255);
  }
  return new TextDecoder().decode(new Uint8Array(out));
}

const msgs = ["", "f", "fo", "foo", "foobar", "Exocomp runs TypeScript!"];
const encoded = msgs.map(base64Encode);
const decoded = encoded.map(base64Decode);
return { encoded, roundtripAll: msgs.every((m, i) => decoded[i] === m) };
