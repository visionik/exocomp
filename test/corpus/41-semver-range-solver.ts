// 41. SemVer Parser, Comparator & Range Matcher (^, ~, >=, <)
interface SemVer {
  major: number;
  minor: number;
  patch: number;
  pre: string;
}

function parseSemVer(raw: string): SemVer {
  const s = raw.startsWith("v") ? raw.slice(1) : raw;
  const dash = s.indexOf("-");
  const core = dash >= 0 ? s.slice(0, dash) : s;
  const pre = dash >= 0 ? s.slice(dash + 1) : "";
  const parts = core.split(".");
  return {
    major: Number(parts[0] ?? 0),
    minor: Number(parts[1] ?? 0),
    patch: Number(parts[2] ?? 0),
    pre,
  };
}

function cmpSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (a.pre === "") return 1;
  if (b.pre === "") return -1;
  return a.pre < b.pre ? -1 : 1;
}

function satisfies(version: string, range: string): boolean {
  const v = parseSemVer(version);
  const clauses = range.trim().split(/\s+/);
  for (const c of clauses) {
    if (c.startsWith("^")) {
      const base = parseSemVer(c.slice(1));
      if (cmpSemVer(v, base) < 0) return false;
      const upper: SemVer =
        base.major > 0
          ? { major: base.major + 1, minor: 0, patch: 0, pre: "" }
          : base.minor > 0
            ? { major: 0, minor: base.minor + 1, patch: 0, pre: "" }
            : { major: 0, minor: 0, patch: base.patch + 1, pre: "" };
      if (cmpSemVer(v, upper) >= 0) return false;
    } else if (c.startsWith("~")) {
      const base = parseSemVer(c.slice(1));
      if (cmpSemVer(v, base) < 0) return false;
      if (v.major !== base.major || v.minor !== base.minor) return false;
    } else if (c.startsWith(">=")) {
      if (cmpSemVer(v, parseSemVer(c.slice(2))) < 0) return false;
    } else if (c.startsWith("<")) {
      if (cmpSemVer(v, parseSemVer(c.slice(1))) >= 0) return false;
    } else {
      if (cmpSemVer(v, parseSemVer(c)) !== 0) return false;
    }
  }
  return true;
}

const versions = ["0.8.9", "0.9.0-beta.1", "0.9.0", "1.2.3", "1.2.9", "1.4.0", "2.0.0"];
const sorted = [...versions].sort((a, b) => cmpSemVer(parseSemVer(a), parseSemVer(b)));
const caret1 = sorted.filter((v) => satisfies(v, "^1.2.3"));
const tilde1 = sorted.filter((v) => satisfies(v, "~1.2.3"));
const caret0 = sorted.filter((v) => satisfies(v, "^0.9.0"));
const compound = sorted.filter((v) => satisfies(v, ">=0.9.0 <2.0.0"));

return { sorted, caret1, tilde1, caret0, compound };
