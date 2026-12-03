// 19: Structured server log extractor using linear-time NFA RegExp
interface LogEntry {
  level: string;
  code: number;
  ms: number;
  path: string;
}

const rawLogs = [
  "[INFO] status=200 latency=14ms path=/api/users",
  "[WARN] status=429 latency=88ms path=/api/search",
  "[ERROR] status=503 latency=412ms path=/api/checkout",
  "[INFO] status=200 latency=9ms path=/api/health",
];

const pattern = /^\[([A-Z]+)\]\s+status=(\d+)\s+latency=(\d+)ms\s+path=(\/\S+)$/;
const parsed: LogEntry[] = [];
for (let i = 0; i < rawLogs.length; i++) {
  const m = pattern.exec(rawLogs[i]);
  if (m !== null) {
    parsed.push({
      level: m[1],
      code: parseInt(m[2], 10),
      ms: parseInt(m[3], 10),
      path: m[4],
    });
  }
}

const errors = parsed.filter((e) => e.code >= 400).map((e) => e.path);
const totalMs = parsed.reduce((s, e) => s + e.ms, 0);
return { count: parsed.length, errors, totalMs };
