// 32: Defensive immutability, Object.assign, Object.entries/keys/values, and prototype safety
const defaults = Object.freeze({ retries: 3, timeoutMs: 5000, mode: "strict" });
const custom = { timeoutMs: 1500, region: "us-east" };
const merged = Object.assign({}, defaults, custom);

let mutateDefaultBlocked = false;
try {
  (defaults as any).retries = 999;
} catch (e) {
  mutateDefaultBlocked = e instanceof TypeError;
}

const entries = Object.entries(merged).map((pair) => `${pair[0]}=${pair[1]}`);
return {
  merged,
  mutateDefaultBlocked,
  entries,
  defaultRetries: defaults.retries,
};
