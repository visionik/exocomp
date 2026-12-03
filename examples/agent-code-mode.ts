/**
 * Exocomp Quickstart 1: AI Agent Code Mode (zero-capability sandbox, parallel tools, EXOC snapshots)
 *
 * Run: node examples/agent-code-mode.ts
 */
import { createExocompSandbox } from "../src/sdk.ts";

const sandbox = await createExocompSandbox();
try {
  const agentScript = `
    interface OrderSummary { sku: string; total: number; discount: number }
    const [basePrice, taxRate, loyalty] = await Promise.all([
      tools.catalog.getPrice("SKU-EXO-9"),
      tools.tax.getRate("CA"),
      tools.crm.getDiscount("cust_42"),
    ]);
    const subtotal: number = basePrice * (1 - loyalty);
    const summary: OrderSummary = {
      sku: "SKU-EXO-9",
      discount: loyalty,
      total: Math.round(subtotal * (1 + taxRate) * 100) / 100,
    };
    return summary;
  `;

  const result = await sandbox.runAgent(agentScript, {
    "catalog.getPrice": async () => 250,
    "tax.getRate": async () => 0.08,
    "crm.getDiscount": async () => 0.1,
  });

  console.log(JSON.stringify({ status: result.status, value: result.value, turns: result.turns, toolCalls: result.toolCalls }));
} finally {
  sandbox.close();
}
