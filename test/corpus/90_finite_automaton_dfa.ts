// 90. Deterministic Finite Automaton (DFA) Engine for Protocol Frame Validation
type State = "START" | "HDR" | "LEN" | "BODY" | "END" | "ERR";

interface DfaSpec {
  initial: State;
  accepting: State[];
  transitions: Record<string, Record<string, State>>;
}

function runDfa(spec: DfaSpec, input: string[]): { state: State; accepted: boolean; steps: number } {
  let cur: State = spec.initial;
  let steps: number = 0;
  for (const sym of input) {
    const row: Record<string, State> | undefined = spec.transitions[cur];
    cur = row && row[sym] ? row[sym] : "ERR";
    steps += 1;
    if (cur === "ERR") break;
  }
  return { state: cur, accepted: spec.accepting.indexOf(cur) >= 0, steps };
}

const frameDfa: DfaSpec = {
  initial: "START",
  accepting: ["END"],
  transitions: {
    START: { SOF: "HDR" },
    HDR: { META: "HDR", SIZE: "LEN" },
    LEN: { DATA: "BODY", EOF: "END" },
    BODY: { DATA: "BODY", EOF: "END" },
    END: {},
  },
};

const r1 = runDfa(frameDfa, ["SOF", "META", "SIZE", "DATA", "DATA", "EOF"]);
const r2 = runDfa(frameDfa, ["SOF", "SIZE", "EOF"]);
const r3 = runDfa(frameDfa, ["SOF", "DATA", "EOF"]);
const r4 = runDfa(frameDfa, ["SOF", "META", "SIZE", "DATA"]);

return `r1=${r1.accepted}:${r1.steps}|r2=${r2.accepted}:${r2.steps}|r3=${r3.accepted}:${r3.state}|r4=${r4.accepted}:${r4.state}`;
