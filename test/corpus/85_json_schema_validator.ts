// 85. Recursive TypeScript JSON Schema Validator
interface SchemaNode {
  type: "object" | "array" | "string" | "number" | "boolean";
  required?: string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  min?: number;
  max?: number;
  minLen?: number;
}

function validate(schema: SchemaNode, value: unknown, path: string, errors: string[]): void {
  if (schema.type === "number") {
    if (typeof value !== "number" || Number.isNaN(value)) {
      errors.push(`${path}:not-number`);
      return;
    }
    if (schema.min !== undefined && value < schema.min) errors.push(`${path}:min`);
    if (schema.max !== undefined && value > schema.max) errors.push(`${path}:max`);
  } else if (schema.type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path}:not-string`);
      return;
    }
    if (schema.minLen !== undefined && value.length < schema.minLen) errors.push(`${path}:minLen`);
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") errors.push(`${path}:not-bool`);
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}:not-array`);
      return;
    }
    if (schema.items) {
      for (let i: number = 0; i < value.length; i++) {
        validate(schema.items, value[i], `${path}[${i}]`, errors);
      }
    }
  } else if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`${path}:not-object`);
      return;
    }
    const obj = value as Record<string, unknown>;
    if (schema.required) {
      for (const req of schema.required) {
        if (obj[req] === undefined) errors.push(`${path}.${req}:missing`);
      }
    }
    if (schema.properties) {
      for (const key of Object.keys(schema.properties)) {
        if (obj[key] !== undefined) {
          validate(schema.properties[key], obj[key], `${path}.${key}`, errors);
        }
      }
    }
  }
}

const toolSchema: SchemaNode = {
  type: "object",
  required: ["name", "timeoutMs", "tags"],
  properties: {
    name: { type: "string", minLen: 2 },
    timeoutMs: { type: "number", min: 10, max: 5000 },
    tags: { type: "array", items: { type: "string", minLen: 1 } },
  },
};

const okErrs: string[] = [];
validate(toolSchema, { name: "search", timeoutMs: 250, tags: ["web", "fast"] }, "$", okErrs);

const badErrs: string[] = [];
validate(toolSchema, { name: "x", timeoutMs: 9999, tags: ["ok", ""] }, "$", badErrs);

return `ok=${okErrs.length}:bad=${badErrs.length}:${badErrs.join("|")}`;
