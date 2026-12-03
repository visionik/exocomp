// Real-world TS Corpus #57: Raft Consensus Log AppendEntries & Commit Index Simulator
interface LogEntry {
  term: number;
  cmd: string;
}

interface AppendReq {
  term: number;
  prevLogIndex: number;
  prevLogTerm: number;
  entries: LogEntry[];
  leaderCommit: number;
}

class RaftNode {
  currentTerm: number = 0;
  commitIndex: number = 0;
  readonly log: LogEntry[] = [{ term: 0, cmd: "GENESIS" }];

  appendEntries(req: AppendReq): { term: number; success: boolean; logLen: number } {
    if (req.term < this.currentTerm) {
      return { term: this.currentTerm, success: false, logLen: this.log.length };
    }
    this.currentTerm = req.term;
    if (req.prevLogIndex >= this.log.length || this.log[req.prevLogIndex].term !== req.prevLogTerm) {
      return { term: this.currentTerm, success: false, logLen: this.log.length };
    }
    let idx = req.prevLogIndex + 1;
    for (let i = 0; i < req.entries.length; i++) {
      const incoming = req.entries[i];
      if (idx < this.log.length) {
        if (this.log[idx].term !== incoming.term) {
          this.log.splice(idx);
          this.log.push(incoming);
        }
      } else {
        this.log.push(incoming);
      }
      idx++;
    }
    if (req.leaderCommit > this.commitIndex) {
      this.commitIndex = Math.min(req.leaderCommit, this.log.length - 1);
    }
    return { term: this.currentTerm, success: true, logLen: this.log.length };
  }
}

const follower = new RaftNode();
const r1 = follower.appendEntries({
  term: 1,
  prevLogIndex: 0,
  prevLogTerm: 0,
  entries: [{ term: 1, cmd: "set x=1" }, { term: 1, cmd: "set y=2" }],
  leaderCommit: 1,
});
// Stale leader rejected
const r2 = follower.appendEntries({
  term: 0,
  prevLogIndex: 0,
  prevLogTerm: 0,
  entries: [{ term: 0, cmd: "bad" }],
  leaderCommit: 0,
});
// Term 2 leader overwrites uncommitted index 2 and advances commitIndex
const r3 = follower.appendEntries({
  term: 2,
  prevLogIndex: 1,
  prevLogTerm: 1,
  entries: [{ term: 2, cmd: "set y=99" }, { term: 2, cmd: "set z=3" }],
  leaderCommit: 3,
});
return {
  ok: [r1.success, r2.success, r3.success],
  term: follower.currentTerm,
  commit: follower.commitIndex,
  cmds: follower.log.slice(1).map((e) => `${e.term}:${e.cmd}`),
};
