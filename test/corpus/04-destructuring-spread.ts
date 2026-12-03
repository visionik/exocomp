// 04: Nested destructuring, default values, rest/spread, optional chaining & nullish coalescing
interface Config {
  host?: string;
  port?: number;
  nested?: { retries?: number; tags?: string[] };
}

function resolveConfig(cfg: Config): { host: string; port: number; retries: number; firstTag: string } {
  const { host = "localhost", port = 8080 } = cfg;
  const retries = cfg.nested?.retries ?? 3;
  const firstTag = cfg.nested?.tags?.[0] ?? "default";
  return { host, port, retries, firstTag };
}

function sumAll(first: number, ...rest: number[]): number {
  return rest.reduce((a, b) => a + b, first);
}

const [head, , third = 99, ...tail] = [10, 20, undefined, 40, 50];
const merged = { ...{ a: 1, b: 2 }, b: 20, c: 3 };
const arr = [1, ...[2, 3], 4];

return {
  c1: resolveConfig({ port: 3000, nested: { tags: ["prod", "edge"] } }),
  c2: resolveConfig({}),
  sum: sumAll(...arr),
  head,
  third,
  tail,
  merged,
};
