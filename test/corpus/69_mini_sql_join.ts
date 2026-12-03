// Real-world TypeScript Corpus #69: Mini SQL Hash Inner Join + GROUP BY + ORDER BY
interface OrderRow {
  orderId: number;
  userId: number;
  amount: number;
}

interface UserRow {
  userId: number;
  region: string;
}

interface RegionSummary {
  region: string;
  orders: number;
  revenue: number;
}

const users: UserRow[] = [
  { userId: 1, region: "US" },
  { userId: 2, region: "EU" },
  { userId: 3, region: "US" },
  { userId: 4, region: "APAC" },
];

const orders: OrderRow[] = [
  { orderId: 101, userId: 1, amount: 120 },
  { orderId: 102, userId: 2, amount: 250 },
  { orderId: 103, userId: 3, amount: 80 },
  { orderId: 104, userId: 2, amount: 150 },
  { orderId: 105, userId: 4, amount: 310 },
  { orderId: 106, userId: 99, amount: 999 }, // orphan -> excluded by INNER JOIN
  { orderId: 107, userId: 1, amount: 60 },
];

const userById = new Map<number, UserRow>();
for (const u of users) userById.set(u.userId, u);

const grouped = new Map<string, RegionSummary>();
for (const o of orders) {
  const u = userById.get(o.userId);
  if (!u) continue;
  let agg = grouped.get(u.region);
  if (!agg) {
    agg = { region: u.region, orders: 0, revenue: 0 };
    grouped.set(u.region, agg);
  }
  agg.orders += 1;
  agg.revenue += o.amount;
}

const result = Array.from(grouped.values()).sort((a, b) => b.revenue - a.revenue);
return result;
