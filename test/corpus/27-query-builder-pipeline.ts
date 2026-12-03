// 27: Fluent SQL-like in-memory collection query builder (where, orderBy, groupBy, select)
interface Employee {
  name: string;
  dept: string;
  salary: number;
  active: boolean;
}

const employees: Employee[] = [
  { name: "Alice", dept: "eng", salary: 180, active: true },
  { name: "Bob", dept: "sales", salary: 120, active: true },
  { name: "Cara", dept: "eng", salary: 210, active: true },
  { name: "Dan", dept: "eng", salary: 150, active: false },
  { name: "Eve", dept: "sales", salary: 140, active: true },
];

class Query<T> {
  rows: T[];
  constructor(rows: T[]) {
    this.rows = rows;
  }
  where(pred: (r: T) => boolean): Query<T> {
    return new Query(this.rows.filter(pred));
  }
  orderBy(cmp: (a: T, b: T) => number): Query<T> {
    return new Query([...this.rows].sort(cmp));
  }
  limit(n: number): Query<T> {
    return new Query(this.rows.slice(0, n));
  }
  select<R>(fn: (r: T) => R): R[] {
    return this.rows.map(fn);
  }
}

const topActive = new Query(employees)
  .where((e) => e.active)
  .orderBy((a, b) => b.salary - a.salary)
  .limit(3)
  .select((e) => `${e.name}:${e.salary}`);

const byDept = new Map();
for (let i = 0; i < employees.length; i++) {
  const e = employees[i];
  if (!e.active) continue;
  byDept.set(e.dept, (byDept.get(e.dept) ?? 0) + e.salary);
}

return { topActive, engTotal: byDept.get("eng"), salesTotal: byDept.get("sales") };
