// 37. Sectioned INI / TOML-like config parser with typed values & lists
type ConfigVal = string | number | boolean | string[];

function parseConfig(src: string): Record<string, Record<string, ConfigVal>> {
  const out: Record<string, Record<string, ConfigVal>> = { default: {} };
  let section = "default";

  for (const rawLine of src.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      if (!out[section]) out[section] = {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    let val: ConfigVal;
    if (rawVal === "true" || rawVal === "false") {
      val = rawVal === "true";
    } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      val = rawVal
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .filter((s) => s.length > 0);
    } else if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
      val = rawVal.slice(1, -1);
    } else if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
      val = Number(rawVal);
    } else {
      val = rawVal;
    }
    out[section][key] = val;
  }
  return out;
}

const cfg = parseConfig(`
# Exocomp agent sandbox configuration
mode = "strict"
[limits]
fuel = 250000
maxMemMb = 16
deterministic = true
[tools]
allow = ["fs.read", "db.query", "http.get"]
`);

return {
  mode: cfg.default.mode,
  fuel: cfg.limits.fuel,
  det: cfg.limits.deterministic,
  allowCount: (cfg.tools.allow as string[]).length,
  firstTool: (cfg.tools.allow as string[])[0],
};
