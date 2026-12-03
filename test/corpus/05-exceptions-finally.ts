// 05: Nested try/catch/finally, error rethrowing, and abrupt completion in finally
function divideChecked(a: number, b: number): number {
  if (b === 0) throw new RangeError("division by zero");
  return a / b;
}

const trace: string[] = [];
let caughtMsg = "";

try {
  trace.push("outer-try");
  try {
    trace.push("inner-try");
    divideChecked(10, 0);
  } catch (e: any) {
    trace.push("inner-catch:" + e.name);
    throw new TypeError("wrapped:" + e.message);
  } finally {
    trace.push("inner-finally");
  }
} catch (e: any) {
  caughtMsg = e.name + ":" + e.message;
  trace.push("outer-catch");
} finally {
  trace.push("outer-finally");
}

function overrideInFinally(): number {
  try {
    return 1;
  } finally {
    return 42;
  }
}

return { trace, caughtMsg, finVal: overrideInFinally() };
