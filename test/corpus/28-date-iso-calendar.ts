// 28: Date UTC arithmetic, ISO formatting, and multi-day calendar bucket aggregation
const DAY_MS = 86400000;
const startMs = 1700000000000; // 2023-11-14T22:13:20.000Z

const days: string[] = [];
for (let i = 0; i < 5; i++) {
  const d = new Date(startMs + i * DAY_MS);
  const iso = d.toISOString();
  days.push(iso.slice(0, 10));
}

const d0 = new Date(startMs);
return {
  startIso: d0.toISOString(),
  year: d0.getUTCFullYear(),
  month: d0.getUTCMonth(),
  date: d0.getUTCDate(),
  hours: d0.getUTCHours(),
  days,
};
