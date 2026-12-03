// 01: TypeScript interfaces, type aliases, unions, numeric & string enums, casts
interface Metric {
  label: string;
  value: number;
  unit?: string;
}

type Status = "ok" | "warn" | "crit";

enum Severity {
  Low = 1,
  Medium = 2,
  High = 3,
}

function classify(m: Metric): { status: Status; sev: Severity } {
  if (m.value >= 90) return { status: "crit", sev: Severity.High };
  if (m.value >= 70) return { status: "warn", sev: Severity.Medium };
  return { status: "ok", sev: Severity.Low };
}

const samples: Metric[] = [
  { label: "cpu", value: 94, unit: "%" },
  { label: "mem", value: 75, unit: "%" },
  { label: "disk", value: 42 },
];

const results = samples.map((s: Metric) => {
  const r = classify(s);
  return `${s.label}:${r.status}:${r.sev}:${s.unit ?? "raw"}`;
});

return results;
