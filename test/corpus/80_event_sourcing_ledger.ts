// 80. Event-Sourced Double-Entry Bank Ledger with Snapshots & Invariant Audit
type LedgerEvent =
  | { seq: number; kind: "OPEN"; acct: string; amount: number }
  | { seq: number; kind: "TRANSFER"; from: string; to: string; amount: number }
  | { seq: number; kind: "FEE"; acct: string; amount: number };

interface LedgerSnapshot {
  lastSeq: number;
  balances: Record<string, number>;
  feesCollected: number;
}

function replayLedger(events: LedgerEvent[], base?: LedgerSnapshot): LedgerSnapshot {
  const balances: Record<string, number> = base ? { ...base.balances } : {};
  let feesCollected: number = base ? base.feesCollected : 0;
  let lastSeq: number = base ? base.lastSeq : 0;

  for (const ev of events) {
    if (ev.seq <= lastSeq) continue;
    if (ev.kind === "OPEN") {
      balances[ev.acct] = (balances[ev.acct] ?? 0) + ev.amount;
    } else if (ev.kind === "TRANSFER") {
      if ((balances[ev.from] ?? 0) >= ev.amount) {
        balances[ev.from] -= ev.amount;
        balances[ev.to] = (balances[ev.to] ?? 0) + ev.amount;
      }
    } else if (ev.kind === "FEE") {
      if ((balances[ev.acct] ?? 0) >= ev.amount) {
        balances[ev.acct] -= ev.amount;
        feesCollected += ev.amount;
      }
    }
    lastSeq = ev.seq;
  }
  return { lastSeq, balances, feesCollected };
}

const log: LedgerEvent[] = [
  { seq: 1, kind: "OPEN", acct: "alice", amount: 1000 },
  { seq: 2, kind: "OPEN", acct: "bob", amount: 500 },
  { seq: 3, kind: "TRANSFER", from: "alice", to: "bob", amount: 250 },
  { seq: 4, kind: "FEE", acct: "bob", amount: 15 },
  { seq: 5, kind: "TRANSFER", from: "bob", to: "alice", amount: 9999 },
  { seq: 6, kind: "TRANSFER", from: "bob", to: "alice", amount: 100 },
];

const snap3: LedgerSnapshot = replayLedger(log.slice(0, 3));
const finalSnap: LedgerSnapshot = replayLedger(log, snap3);
const total: number = finalSnap.balances.alice + finalSnap.balances.bob + finalSnap.feesCollected;
return `seq=${finalSnap.lastSeq}:alice=${finalSnap.balances.alice}:bob=${finalSnap.balances.bob}:fees=${finalSnap.feesCollected}:sum=${total}`;
