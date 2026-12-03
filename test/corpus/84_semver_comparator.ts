// 84. SemVer Parser, Comparator & Prerelease Sorter
interface SemVer {
  raw: string;
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parseSemVer(raw: string): SemVer {
  const dash: number = raw.indexOf("-");
  const core: string = dash >= 0 ? raw.slice(0, dash) : raw;
  const preStr: string = dash >= 0 ? raw.slice(dash + 1) : "";
  const parts: string[] = core.split(".");
  return {
    raw,
    major: Number(parts[0]),
    minor: Number(parts[1]),
    patch: Number(parts[2]),
    pre: preStr.length > 0 ? preStr.split(".") : [],
  };
}

function cmpSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len: number = Math.min(a.pre.length, b.pre.length);
  for (let i: number = 0; i < len; i++) {
    const x: string = a.pre[i];
    const y: string = b.pre[i];
    if (x === y) continue;
    const xn: number = Number(x);
    const yn: number = Number(y);
    const xIsNum: boolean = !Number.isNaN(xn);
    const yIsNum: boolean = !Number.isNaN(yn);
    if (xIsNum && yIsNum) return xn - yn;
    if (xIsNum) return -1;
    if (yIsNum) return 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

const versions: string[] = [
  "2.0.0",
  "1.0.0-alpha.1",
  "1.0.0",
  "1.0.0-beta.2",
  "1.0.0-alpha",
  "1.2.0",
  "1.0.0-beta.11",
  "1.0.0-rc.1",
];

const sorted: string[] = versions
  .map(parseSemVer)
  .sort(cmpSemVer)
  .map((v: SemVer): string => v.raw);

return sorted.join(" < ");
