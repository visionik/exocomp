// 35. 5-field Cron expression parser & minute matcher
function parseField(expr: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of expr.split(",")) {
    const slash = part.split("/");
    const step = slash.length === 2 ? Number(slash[1]) : 1;
    const rangeStr = slash[0];
    let lo = min;
    let hi = max;
    if (rangeStr !== "*") {
      const dash = rangeStr.split("-");
      if (dash.length === 2) {
        lo = Number(dash[0]);
        hi = Number(dash[1]);
      } else {
        lo = Number(rangeStr);
        hi = slash.length === 2 ? max : lo;
      }
    }
    for (let v = lo; v <= hi; v += step) {
      if (v >= min && v <= max) out.add(v);
    }
  }
  return out;
}

interface CronSchedule {
  min: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  mon: Set<number>;
  dow: Set<number>;
}

function parseCron(spec: string): CronSchedule {
  const f = spec.trim().split(/\s+/);
  return {
    min: parseField(f[0], 0, 59),
    hour: parseField(f[1], 0, 23),
    dom: parseField(f[2], 1, 31),
    mon: parseField(f[3], 1, 12),
    dow: parseField(f[4], 0, 6),
  };
}

function matches(c: CronSchedule, min: number, hour: number, dom: number, mon: number, dow: number): boolean {
  return c.min.has(min) && c.hour.has(hour) && c.dom.has(dom) && c.mon.has(mon) && c.dow.has(dow);
}

const sched = parseCron("*/15 9-17 * 1,6,12 1-5");
let hitsInDay = 0;
for (let h = 0; h < 24; h++) {
  for (let m = 0; m < 60; m++) {
    if (matches(sched, m, h, 10, 6, 3)) hitsInDay++;
  }
}
const weekendHit = matches(sched, 0, 10, 10, 6, 0);
const wrongMonth = matches(sched, 0, 10, 10, 7, 3);
return { hitsInDay, weekendHit, wrongMonth, minCount: sched.min.size };
