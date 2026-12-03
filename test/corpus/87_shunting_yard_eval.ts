// 87. Dijkstra Shunting-Yard Infix-to-RPN Parser & Expression Evaluator
function evalInfix(expr: string): number {
  const tokens: string[] = [];
  let i: number = 0;
  while (i < expr.length) {
    const ch: string = expr[i];
    if (ch === " ") {
      i += 1;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j: number = i;
      while (j < expr.length && ((expr[j] >= "0" && expr[j] <= "9") || expr[j] === ".")) j += 1;
      tokens.push(expr.slice(i, j));
      i = j;
    } else {
      tokens.push(ch);
      i += 1;
    }
  }

  const prec: Record<string, number> = { "+": 1, "-": 1, "*": 2, "/": 2 };
  const output: string[] = [];
  const ops: string[] = [];

  for (const tok of tokens) {
    if (tok[0] >= "0" && tok[0] <= "9") {
      output.push(tok);
    } else if (tok === "(") {
      ops.push(tok);
    } else if (tok === ")") {
      while (ops.length > 0 && ops[ops.length - 1] !== "(") {
        output.push(ops.pop() as string);
      }
      ops.pop();
    } else {
      while (ops.length > 0 && ops[ops.length - 1] !== "(" && prec[ops[ops.length - 1]] >= prec[tok]) {
        output.push(ops.pop() as string);
      }
      ops.push(tok);
    }
  }
  while (ops.length > 0) output.push(ops.pop() as string);

  const stack: number[] = [];
  for (const tok of output) {
    if (tok === "+" || tok === "-" || tok === "*" || tok === "/") {
      const b: number = stack.pop() as number;
      const a: number = stack.pop() as number;
      if (tok === "+") stack.push(a + b);
      else if (tok === "-") stack.push(a - b);
      else if (tok === "*") stack.push(a * b);
      else stack.push(a / b);
    } else {
      stack.push(Number(tok));
    }
  }
  return stack[0];
}

const r1: number = evalInfix("3 + 4 * 2 / (1 - 5)");
const r2: number = evalInfix("(12 + 8) * (7 - 3) / 4 + 10");
const r3: number = evalInfix("100 - (6 * (4 + 3) - 12) / 5");
return `r1=${r1}:r2=${r2}:r3=${r3}`;
