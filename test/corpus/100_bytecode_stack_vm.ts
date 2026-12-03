// 100. Self-Hosted Typed Mini Stack Bytecode VM Running Inside Exocomp!
type Op = "PUSH" | "ADD" | "SUB" | "MUL" | "DUP" | "LOAD" | "STORE" | "JNZ" | "HALT";

interface Instr {
  op: Op;
  arg?: number;
}

function runMiniVm(prog: Instr[], numSlots: number): number {
  const stack: number[] = [];
  const slots: number[] = new Array<number>(numSlots).fill(0);
  let pc: number = 0;

  while (pc < prog.length) {
    const ins: Instr = prog[pc];
    pc += 1;
    if (ins.op === "PUSH") {
      stack.push(ins.arg as number);
    } else if (ins.op === "ADD") {
      const b: number = stack.pop() as number;
      const a: number = stack.pop() as number;
      stack.push(a + b);
    } else if (ins.op === "SUB") {
      const b: number = stack.pop() as number;
      const a: number = stack.pop() as number;
      stack.push(a - b);
    } else if (ins.op === "MUL") {
      const b: number = stack.pop() as number;
      const a: number = stack.pop() as number;
      stack.push(a * b);
    } else if (ins.op === "DUP") {
      stack.push(stack[stack.length - 1]);
    } else if (ins.op === "LOAD") {
      stack.push(slots[ins.arg as number]);
    } else if (ins.op === "STORE") {
      slots[ins.arg as number] = stack.pop() as number;
    } else if (ins.op === "JNZ") {
      const cond: number = stack.pop() as number;
      if (cond !== 0) pc = ins.arg as number;
    } else if (ins.op === "HALT") {
      break;
    }
  }
  return stack[stack.length - 1];
}

// Compute 10! (3628800) in the mini stack VM: slot[0]=acc=1, slot[1]=n=10
const fact10: Instr[] = [
  { op: "PUSH", arg: 1 }, { op: "STORE", arg: 0 },
  { op: "PUSH", arg: 10 }, { op: "STORE", arg: 1 },
  // loop (pc=4): acc = acc * n; n = n - 1; if (n != 0) goto 4
  { op: "LOAD", arg: 0 }, { op: "LOAD", arg: 1 }, { op: "MUL" }, { op: "STORE", arg: 0 },
  { op: "LOAD", arg: 1 }, { op: "PUSH", arg: 1 }, { op: "SUB" }, { op: "DUP" }, { op: "STORE", arg: 1 },
  { op: "JNZ", arg: 4 },
  { op: "LOAD", arg: 0 }, { op: "HALT" },
];

return `fact10=${runMiniVm(fact10, 2)}`;
