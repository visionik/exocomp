// 16: Typed finite state machine (checkout order workflow with guards & audit trail)
type OrderState = "draft" | "validated" | "paid" | "shipped" | "cancelled";

interface OrderCtx {
  state: OrderState;
  items: number;
  totalCents: number;
  log: string[];
}

function transition(ctx: OrderCtx, event: string, arg?: number): boolean {
  if (ctx.state === "draft" && event === "VALIDATE") {
    if (ctx.items <= 0) return false;
    ctx.state = "validated";
    ctx.log.push("draft->validated");
    return true;
  }
  if (ctx.state === "validated" && event === "PAY") {
    if ((arg ?? 0) < ctx.totalCents) return false;
    ctx.state = "paid";
    ctx.log.push("validated->paid");
    return true;
  }
  if (ctx.state === "paid" && event === "SHIP") {
    ctx.state = "shipped";
    ctx.log.push("paid->shipped");
    return true;
  }
  if ((ctx.state === "draft" || ctx.state === "validated") && event === "CANCEL") {
    ctx.state = "cancelled";
    ctx.log.push(ctx.state);
    return true;
  }
  return false;
}

const order: OrderCtx = { state: "draft", items: 3, totalCents: 2500, log: [] };
const r1 = transition(order, "SHIP");       // rejected
const r2 = transition(order, "VALIDATE");   // ok
const r3 = transition(order, "PAY", 1000);  // rejected (insufficient)
const r4 = transition(order, "PAY", 2500);  // ok
const r5 = transition(order, "CANCEL");     // rejected (already paid)
const r6 = transition(order, "SHIP");       // ok

return { state: order.state, results: [r1, r2, r3, r4, r5, r6], log: order.log };
