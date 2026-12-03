// 45. GitHub-Flavored Markdown Table Parser & Alignment Extractor
type Align = "left" | "center" | "right";

interface MdTable {
  headers: string[];
  aligns: Align[];
  rows: Array<Record<string, string>>;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function parseAlign(cell: string): Align {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

function parseMarkdownTable(md: string): MdTable {
  const lines = md
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l.includes("|"));
  const headers = splitRow(lines[0]!);
  const aligns = splitRow(lines[1]!).map(parseAlign);
  const rows: Array<Record<string, string>> = [];
  for (let i = 2; i < lines.length; i++) {
    const cells = splitRow(lines[i]!);
    const rec: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      rec[headers[j]!] = cells[j] ?? "";
    }
    rows.push(rec);
  }
  return { headers, aligns, rows };
}

const sample = `
| Engine | Mode | Latency |
| :--- | :---: | ---: |
| Exocomp | Native -O3 | 13.0ms |
| Exocomp | WASM SIMD | 0.69us |
| Node V8 | Cold TS | 17.7ms |
`;

const parsed = parseMarkdownTable(sample);
return {
  headers: parsed.headers,
  aligns: parsed.aligns,
  rowCount: parsed.rows.length,
  simdLatency: parsed.rows[1]!.Latency,
};
