// 49. Exact Base-10 Fixed-Point Financial Ledger (4 decimal places, zero IEEE-754 drift)
const SCALE = 10000;

class Money {
  readonly units: number;
  constructor(units: number) {
    this.units = Math.round(units);
  }
  static parse(s: string): Money {
    const neg = s.startsWith("-");
    const clean = neg ? s.slice(1) : s;
    const [wholeStr, fracStr = ""] = clean.split(".");
    const fracPadded = (fracStr + "0000").slice(0, 4);
    const total = Number(wholeStr) * SCALE + Number(fracPadded);
    return new Money(neg ? -total : total);
  }
  add(other: Money): Money { return new Money(this.units + other.units); }
  sub(other: Money): Money { return new Money(this.units - other.units); }
  mulBps(bps: number): Money { return new Money(Math.round((this.units * bps) / 10000)); }
  format(): string {
    const neg = this.units < 0;
    const abs = Math.abs(this.units);
    const whole = Math.floor(abs / SCALE);
    const frac = String(abs % SCALE).padStart(4, "0");
    return `${neg ? "-" : ""}${whole}.${frac}`;
  }
}

interface Tx {
  account: string;
  amount: string;
  feeBps: number;
}

const txs: Tx[] = [
  { account: "alice", amount: "100.1000", feeBps: 25 },
  { account: "alice", amount: "0.2000", feeBps: 0 },
  { account: "bob", amount: "250.5500", feeBps: 50 },
  { account: "alice", amount: "-19.9900", feeBps: 10 },
];

const balances = new Map<string, Money>();
let totalFees = new Money(0);
for (const tx of txs) {
  const amt = Money.parse(tx.amount);
  const fee = tx.feeBps > 0 ? new Money(Math.abs(amt.units)).mulBps(tx.feeBps) : new Money(0);
  const prev = balances.get(tx.account) ?? new Money(0);
  balances.set(tx.account, prev.add(amt).sub(fee));
  totalFees = totalFees.add(fee);
}

return {
  alice: balances.get("alice")!.format(),
  bob: balances.get("bob")!.format(),
  totalFees: totalFees.format(),
  exact01Plus02: Money.parse("0.1").add(Money.parse("0.2")).format(),
};
