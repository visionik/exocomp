// 06: Mini-Zod runtime TypeScript schema validator
interface ParseResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

interface Schema<T> {
  safeParse(val: any): ParseResult<T>;
}

const z = {
  string(minLen?: number): Schema<string> {
    return {
      safeParse(v: any): ParseResult<string> {
        if (typeof v !== "string") return { ok: false, error: "expected string" };
        if (minLen !== undefined && v.length < minLen) return { ok: false, error: "string too short" };
        return { ok: true, data: v };
      },
    };
  },
  number(min?: number, max?: number): Schema<number> {
    return {
      safeParse(v: any): ParseResult<number> {
        if (typeof v !== "number" || Number.isNaN(v)) return { ok: false, error: "expected number" };
        if (min !== undefined && v < min) return { ok: false, error: "number below min" };
        if (max !== undefined && v > max) return { ok: false, error: "number above max" };
        return { ok: true, data: v };
      },
    };
  },
  array<T>(item: Schema<T>): Schema<T[]> {
    return {
      safeParse(v: any): ParseResult<T[]> {
        if (!Array.isArray(v)) return { ok: false, error: "expected array" };
        const out: T[] = [];
        for (let i = 0; i < v.length; i++) {
          const r = item.safeParse(v[i]);
          if (!r.ok) return { ok: false, error: `[${i}]: ${r.error}` };
          out.push(r.data as T);
        }
        return { ok: true, data: out };
      },
    };
  },
  object(shape: Record<string, Schema<any>>): Schema<any> {
    return {
      safeParse(v: any): ParseResult<any> {
        if (v === null || typeof v !== "object" || Array.isArray(v)) {
          return { ok: false, error: "expected object" };
        }
        const out: any = {};
        const keys = Object.keys(shape);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const r = shape[k].safeParse(v[k]);
          if (!r.ok) return { ok: false, error: `${k}: ${r.error}` };
          out[k] = r.data;
        }
        return { ok: true, data: out };
      },
    };
  },
};

const userSchema = z.object({
  username: z.string(3),
  age: z.number(18, 120),
  roles: z.array(z.string(2)),
});

const valid = userSchema.safeParse({ username: "ada", age: 36, roles: ["admin", "dev"] });
const badAge = userSchema.safeParse({ username: "ada", age: 12, roles: ["dev"] });
const badRole = userSchema.safeParse({ username: "ada", age: 25, roles: ["ok", "x"] });

return { valid, badAge, badRole };
