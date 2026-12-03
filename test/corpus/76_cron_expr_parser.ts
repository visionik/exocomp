// 76. 5-Field POSIX Cron Expression Parser & Schedule Matcher
function parseCronField(field: string, min: number, max: number): number[] {
  const seen = new Set<number>();
  const parts: string[] = field.split(",");
  for (const part of parts) {
    const slashParts: string[] = part.split("/");
    const rangeStr: string = slashParts[0];
    const step: number = slashParts.length > 1 ? Number(slashParts[1]) : 1;
    let lo: number = min;
    let hi: number = max;
    if (rangeStr !== "*") {
      const dashParts: string[] = rangeStr.split("-");
      lo = Number(dashParts[0]);
      hi = dashParts.length > 1 ? Number(dashParts[1]) : lo;
    }
    for (let v: number = lo; v <= hi; v += step) {
      if (v >= min && v <= max) seen.add(v);
    }
  }
  const out: number[] = [];
  for (const v of seen) out.push(v);
  out.sort((a: number, b: number): number => a - b);
  return out;
}

interface CronSchedule {
  minutes: number[];
  hours: number[];
  dom: number[];
  months: number[];
  dow: number[];
}

function parseCron(expr: string): CronSchedule {
  const f: string[] = expr.trim().split(" ").filter((x: string): boolean => x.length > 0);
  return {
    minutes: parseCronField(f[0], 0, 59),
    hours: parseCronField(f[1], 0, 23),
    dom: parseCronField(f[2], 1, 31),
    months: parseCronField(f[3], 1, 12),
    dow: parseCronField(f[4], 0, 6),
  };
}

function cronMatches(s: CronSchedule, min: number, hr: number, dom: number, mon: number, dow: number): boolean {
  return (
    s.minutes.includes(min) &&
    s.hours.includes(hr) &&
    s.dom.includes(dom) &&
    s.months.includes(mon) &&
    s.dow.includes(dow)
  );
}

const sched = parseCron("*/15 9-17 1,15 * 1-5");
const m1: boolean = cronMatches(sched, 30, 10, 15, 6, 3);
const m2: boolean = cronMatches(sched, 10, 10, 15, 6, 3);
const m3: boolean = cronMatches(sched, 45, 17, 1, 12, 5);
const m4: boolean = cronMatches(sched, 0, 18, 1, 12, 5);
return `${sched.minutes.join(",")}|${sched.hours.length}|${m1},${m2},${m3},${m4}`;
