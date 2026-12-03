// 99. In-Memory Relational Query Engine (WHERE + GROUP BY + SUM/COUNT + ORDER BY)
interface SaleRow {
  region: string;
  product: string;
  qty: number;
  price: number;
}

interface RegionAgg {
  region: string;
  revenue: number;
  orders: number;
}

const sales: SaleRow[] = [
  { region: "us", product: "cpu", qty: 4, price: 250 },
  { region: "eu", product: "gpu", qty: 2, price: 600 },
  { region: "us", product: "ram", qty: 10, price: 40 },
  { region: "ap", product: "cpu", qty: 3, price: 250 },
  { region: "eu", product: "ram", qty: 5, price: 40 },
  { region: "us", product: "gpu", qty: 1, price: 600 },
  { region: "ap", product: "ram", qty: 2, price: 40 },
];

// SELECT region, SUM(qty*price) AS revenue, COUNT(*) AS orders FROM sales WHERE qty >= 2 GROUP BY region ORDER BY revenue DESC
const groups: Record<string, RegionAgg> = {};
for (const row of sales) {
  if (row.qty < 2) continue;
  let g: RegionAgg | undefined = groups[row.region];
  if (!g) {
    g = { region: row.region, revenue: 0, orders: 0 };
    groups[row.region] = g;
  }
  g.revenue += row.qty * row.price;
  g.orders += 1;
}

const ranked: RegionAgg[] = Object.keys(groups)
  .map((k: string): RegionAgg => groups[k])
  .sort((a: RegionAgg, b: RegionAgg): number => (b.revenue !== a.revenue ? b.revenue - a.revenue : (a.region < b.region ? -1 : 1)));

return ranked.map((r: RegionAgg): string => `${r.region}:${r.revenue}/${r.orders}`).join("|");
