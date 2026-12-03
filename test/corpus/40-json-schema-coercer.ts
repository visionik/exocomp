// 40. Recursive JSON Schema Validator + Default Filler + Error Collector
interface Schema {
  type: "object" | "string" | "number" | "boolean" | "array";
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  min?: number;
  max?: number;
  defaultVal?: unknown;
}

function validateAndFill(schema: Schema, input: unknown, path: string, errors: string[]): unknown {
  const val = input === undefined && schema.defaultVal !== undefined ? schema.defaultVal : input;
  if (schema.type === "string") {
    if (typeof val !== "string") errors.push(`${path}:expected string`);
    return val;
  }
  if (schema.type === "boolean") {
    if (typeof val !== "boolean") errors.push(`${path}:expected boolean`);
    return val;
  }
  if (schema.type === "number") {
    if (typeof val !== "number" || Number.isNaN(val)) {
      errors.push(`${path}:expected number`);
      return val;
    }
    if (schema.min !== undefined && val < schema.min) errors.push(`${path}:min ${schema.min}`);
    if (schema.max !== undefined && val > schema.max) errors.push(`${path}:max ${schema.max}`);
    return val;
  }
  if (schema.type === "array") {
    if (!Array.isArray(val)) {
      errors.push(`${path}:expected array`);
      return val;
    }
    return val.map((el, i) => (schema.items ? validateAndFill(schema.items, el, `${path}[${i}]`, errors) : el));
  }
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    errors.push(`${path}:expected object`);
    return val;
  }
  const rec = val as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rec };
  if (schema.required) {
    for (const reqKey of schema.required) {
      if (out[reqKey] === undefined && !(schema.properties && schema.properties[reqKey]?.defaultVal !== undefined)) {
        errors.push(`${path}.${reqKey}:required`);
      }
    }
  }
  if (schema.properties) {
    for (const [k, propSchema] of Object.entries(schema.properties)) {
      if (out[k] !== undefined || propSchema.defaultVal !== undefined) {
        out[k] = validateAndFill(propSchema, out[k], `${path}.${k}`, errors);
      }
    }
  }
  return out;
}

const toolSchema: Schema = {
  type: "object",
  required: ["query", "limit"],
  properties: {
    query: { type: "string" },
    limit: { type: "number", min: 1, max: 100, defaultVal: 25 },
    tags: { type: "array", items: { type: "string" }, defaultVal: [] },
  },
};

const errs1: string[] = [];
const filled = validateAndFill(toolSchema, { query: "exocomp" }, "$", errs1) as Record<string, unknown>;
const errs2: string[] = [];
validateAndFill(toolSchema, { limit: 500, tags: ["ok", 42] }, "$", errs2);

return {
  ok1: errs1.length === 0,
  filledLimit: filled.limit,
  err2Count: errs2.length,
  errs2: errs2.join(";"),
};
