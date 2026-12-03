// Real-world TS Corpus #60: 5-Field Cron Expression Parser & Next-Trigger Evaluator
function parseCronField(expr: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  const parts = expr.split(",");
  for (const part of parts) {
    const slash = part.indexOf("/");
    const step = slash >= 0 ? Number(part.slice(slash + 1)) : 1;
    const base = slash >= 0 ? part.slice(0, slash) : part;
    let lo = min;
    let hi = max;
    if (base !== "*") {
      const dash = base.indexOf("-");
      if (dash >= 0) {
        lo = Number(base.slice(0, dash));
        hi = Number(base.slice(dash + 1));
      } else {
        lo = Number(base);
        hi = slash >= 0 ? max : lo;
      }
    }
    for (let v = lo; v <= hi; v += step) {
      if (v >= min && v <= max) out.add(v);
    }
  }
  return out;
}

interface CronSchedule {
  mins: Set<number>;
  hours: Set<number>;
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
}

function parseCron(spec: string): CronSchedule {
  const f = spec.trim().split(/\s+/);
  return {
    mins: parseCronField(f[0], 0, 59),
    hours: parseCronField(f[1], 0, 23),
    dom: parseCronField(f[2], 1, 31),
    months: parseCronField(f[3], 1, 12),
    dow: parseCronField(f[4], 0, 6),
  };
}

function nextTrigger(spec: string, startMin: number, startHour: number, day: number, month: number, dow: number): string {
  const s = parseCron(spec);
  let m = startMin + 1;
  let h = startHour;
  let d = day;
  let wd = dow;
  for (let steps = 0; steps < 10000; steps++) {
    if (m >= 60) { m = 0; h++; }
    if (h >= 24) { h = 0; d++; wd = (wd + 1) % 7; }
    if (s.months.has(month) && s.dom.has(d) && s.dow.has(wd) && s.hours.has(h) && s.mins.has(m)) {
      return `day=${d} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
    m++;
  }
  return "none";
}

return {
  every15: nextTrigger("*/15 9-17 * * 1-5", 16, 9, 10, 6, 3),
  weekendSkip: nextTrigger("0 8 * * 1-5", 30, 18, 12, 6, 5),
  multiList: nextTrigger("5,35 12,18 * * *", 10, 12, 1, 1, 1),
};
