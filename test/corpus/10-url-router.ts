// 10: HTTP URL router with path parameter extraction and URLSearchParams query parsing
interface Route {
  pattern: string[];
  handler: string;
}

class Router {
  routes: Route[];
  constructor() {
    this.routes = [];
  }
  add(path: string, handler: string): void {
    this.routes.push({ pattern: path.split("/").filter((s) => s.length > 0), handler });
  }
  match(rawUrl: string): any {
    const u = new URL(rawUrl);
    const segs = u.pathname.split("/").filter((s) => s.length > 0);
    for (let r = 0; r < this.routes.length; r++) {
      const rt = this.routes[r];
      if (rt.pattern.length !== segs.length) continue;
      const params: any = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = rt.pattern[i];
        if (p.startsWith(":")) {
          params[p.slice(1)] = decodeURIComponent(segs[i]);
        } else if (p !== segs[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        return {
          handler: rt.handler,
          params,
          page: u.searchParams.get("page") ?? "1",
          tags: u.searchParams.getAll("tag"),
        };
      }
    }
    return null;
  }
}

const router = new Router();
router.add("/api/users/:id/posts/:slug", "getPost");
router.add("/api/health", "health");

return {
  m1: router.match("https://exocomp.dev/api/users/42/posts/hello%20world?page=3&tag=ts&tag=vm"),
  m2: router.match("https://exocomp.dev/api/health"),
  m3: router.match("https://exocomp.dev/api/unknown"),
};
