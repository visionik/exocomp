// 43. Mini SQL WHERE Predicate Evaluator (AND / OR / IN / LIKE / Comparisons)
interface Row {
  id: number;
  dept: string;
  role: string;
  salary: number;
  active: boolean;
}

type Pred =
  | { op: "and"; left: Pred; right: Pred }
  | { op: "or"; left: Pred; right: Pred }
  | { op: "eq" | "gt" | "lte"; col: keyof Row; val: string | number | boolean }
  | { op: "in"; col: keyof Row; vals: Array<string | number> }
  | { op: "like"; col: keyof Row; pattern: string };

function likeMatch(text: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
  return new RegExp(`^${escaped}$`).test(text);
}

function evalPred(p: Pred, row: Row): boolean {
  if (p.op === "and") return evalPred(p.left, row) && evalPred(p.right, row);
  if (p.op === "or") return evalPred(p.left, row) || evalPred(p.right, row);
  const v = row[p.col];
  if (p.op === "eq") return v === p.val;
  if (p.op === "gt") return (v as number) > (p.val as number);
  if (p.op === "lte") return (v as number) <= (p.val as number);
  if (p.op === "in") return p.vals.includes(v as string | number);
  return typeof v === "string" && likeMatch(v, p.pattern);
}

const rows: Row[] = [
  { id: 1, dept: "eng", role: "staff_engineer", salary: 195, active: true },
  { id: 2, dept: "eng", role: "junior_engineer", salary: 115, active: true },
  { id: 3, dept: "sales", role: "account_exec", salary: 160, active: false },
  { id: 4, dept: "ml", role: "research_scientist", salary: 220, active: true },
  { id: 5, dept: "eng", role: "principal_engineer", salary: 250, active: true },
];

const where: Pred = {
  op: "and",
  left: { op: "eq", col: "active", val: true },
  right: {
    op: "or",
    left: {
      op: "and",
      left: { op: "in", col: "dept", vals: ["eng", "ml"] },
      right: { op: "gt", col: "salary", val: 180 },
    },
    right: { op: "like", col: "role", pattern: "junior_%" },
  },
};

const matched = rows.filter((r) => evalPred(where, r));
return {
  ids: matched.map((r) => r.id),
  totalSalary: matched.reduce((acc, r) => acc + r.salary, 0),
};
