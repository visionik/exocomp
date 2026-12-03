// 50. Base64URL JWT Header/Payload Decoder & Claims Policy Verifier
const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Url(input: string): string {
  const norm = input.replace(/-/g, "+").replace(/_/g, "/");
  const bytes: number[] = [];
  let buf = 0;
  let bits = 0;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === "=") break;
    const v = B64_ALPHA.indexOf(ch);
    if (v < 0) throw new Error("Invalid base64url char");
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buf >> bits) & 0xff);
    }
  }
  return bytes.map((b) => String.fromCharCode(b)).join("");
}

function encodeBase64Url(str: string): string {
  let out = "";
  let buf = 0;
  let bits = 0;
  for (let i = 0; i < str.length; i++) {
    buf = (buf << 8) | (str.charCodeAt(i) & 0xff);
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += B64_ALPHA[(buf >> bits) & 63];
    }
  }
  if (bits > 0) out += B64_ALPHA[(buf << (6 - bits)) & 63];
  return out.replace(/\+/g, "-").replace(/\//g, "_");
}

interface Claims {
  sub: string;
  iss: string;
  aud: string;
  exp: number;
  nbf: number;
  scopes: string[];
}

function verifyToken(token: string, nowSec: number, expectedIss: string, expectedAud: string): { valid: boolean; reason: string; sub?: string; scopeCount?: number } {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "malformed" };
  const header = JSON.parse(decodeBase64Url(parts[0]!)) as { alg: string; typ: string };
  if (header.alg !== "HS256" || header.typ !== "JWT") return { valid: false, reason: "bad_header" };
  const claims = JSON.parse(decodeBase64Url(parts[1]!)) as Claims;
  if (claims.iss !== expectedIss) return { valid: false, reason: "bad_iss" };
  if (claims.aud !== expectedAud) return { valid: false, reason: "bad_aud" };
  if (nowSec < claims.nbf) return { valid: false, reason: "not_yet_valid" };
  if (nowSec >= claims.exp) return { valid: false, reason: "expired" };
  return { valid: true, reason: "ok", sub: claims.sub, scopeCount: claims.scopes.length };
}

const hdr = encodeBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
const pay = encodeBase64Url(
  JSON.stringify({
    sub: "agent-007",
    iss: "exocomp.auth",
    aud: "codemode",
    nbf: 1700000000,
    exp: 1700003600,
    scopes: ["kv:read", "db:query", "net:fetch"],
  }),
);
const tok = `${hdr}.${pay}.sig_placeholder`;

return {
  ok: verifyToken(tok, 1700001000, "exocomp.auth", "codemode"),
  expired: verifyToken(tok, 1700009999, "exocomp.auth", "codemode"),
  wrongAud: verifyToken(tok, 1700001000, "exocomp.auth", "other"),
};
