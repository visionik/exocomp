// 07: SemVer 2.0.0 parser, comparator, and range matcher
interface SemVer {
  major: number;
  minor: number;
  patch: number;
  pre: string;
}

function parseSemver(s: string): SemVer {
  const dash = s.indexOf("-");
  const core = dash >= 0 ? s.slice(0, dash) : s;
  const pre = dash >= 0 ? s.slice(dash + 1) : "";
  const parts = core.split(".");
  return {
    major: parseInt(parts[0], 10),
    minor: parseInt(parts[1], 10),
    patch: parseInt(parts[2], 10),
    pre,
  };
}

function cmpSemver(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (a.pre === "") return 1;
  if (b.pre === "") return -1;
  return a.pre < b.pre ? -1 : 1;
}

function satisfiesCaret(v: SemVer, base: SemVer): boolean {
  if (cmpSemver(v, base) < 0) return false;
  if (base.major > 0) return v.major === base.major;
  if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
  return v.major === 0 && v.minor === 0 && v.patch === base.patch;
}

const versions = ["1.2.0", "1.2.10", "1.2.2", "2.0.0", "1.2.0-alpha.1", "0.9.5"];
const sorted = [...versions].sort((a, b) => cmpSemver(parseSemver(a), parseSemver(b)));
const base = parseSemver("1.2.2");
const matching = sorted.filter((s) => satisfiesCaret(parseSemver(s), base));

return { sorted, matching };
