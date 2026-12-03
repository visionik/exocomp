// 77. HTTP Path Router with Static, :param, and *wildcard Matching
interface Route {
  method: string;
  pattern: string;
  handler: string;
}

interface MatchResult {
  handler: string;
  params: Record<string, string>;
}

function matchRoute(routes: Route[], method: string, path: string): MatchResult | null {
  const segs: string[] = path.split("/").filter((s: string): boolean => s.length > 0);
  for (const r of routes) {
    if (r.method !== method) continue;
    const pat: string[] = r.pattern.split("/").filter((s: string): boolean => s.length > 0);
    const params: Record<string, string> = {};
    let ok: boolean = true;
    let i: number = 0;
    while (i < pat.length) {
      const p: string = pat[i];
      if (p.startsWith("*")) {
        params[p.slice(1) || "wildcard"] = segs.slice(i).join("/");
        return { handler: r.handler, params };
      }
      if (i >= segs.length) {
        ok = false;
        break;
      }
      if (p.startsWith(":")) {
        params[p.slice(1)] = segs[i];
      } else if (p !== segs[i]) {
        ok = false;
        break;
      }
      i += 1;
    }
    if (ok && i === segs.length) return { handler: r.handler, params };
  }
  return null;
}

const routes: Route[] = [
  { method: "GET", pattern: "/api/v1/users/:id", handler: "getUser" },
  { method: "POST", pattern: "/api/v1/users/:id/roles/:role", handler: "addRole" },
  { method: "GET", pattern: "/files/*filepath", handler: "serveFile" },
];
const r1 = matchRoute(routes, "GET", "/api/v1/users/42");
const r2 = matchRoute(routes, "POST", "/api/v1/users/7/roles/admin");
const r3 = matchRoute(routes, "GET", "/files/docs/2026/spec.md");
const r4 = matchRoute(routes, "DELETE", "/api/v1/users/42");
return `${r1?.handler}:${r1?.params.id}|${r2?.handler}:${r2?.params.id}:${r2?.params.role}|${r3?.handler}:${r3?.params.filepath}|${r4 === null}`;
