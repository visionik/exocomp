// 42. HTTP Path Router Trie with :param & *wildcard Captures
interface RouteNode {
  staticKids: Map<string, RouteNode>;
  paramName: string | null;
  paramKid: RouteNode | null;
  wildcardName: string | null;
  wildcardHandler: string | null;
  handler: string | null;
}

function mkNode(): RouteNode {
  return {
    staticKids: new Map(),
    paramName: null,
    paramKid: null,
    wildcardName: null,
    wildcardHandler: null,
    handler: null,
  };
}

class Router {
  private root: RouteNode = mkNode();

  add(pattern: string, handler: string): void {
    const segs = pattern.split("/").filter((s) => s.length > 0);
    let cur = this.root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      if (seg.startsWith("*")) {
        cur.wildcardName = seg.slice(1);
        cur.wildcardHandler = handler;
        return;
      }
      if (seg.startsWith(":")) {
        if (!cur.paramKid) cur.paramKid = mkNode();
        cur.paramName = seg.slice(1);
        cur = cur.paramKid;
      } else {
        let next = cur.staticKids.get(seg);
        if (!next) {
          next = mkNode();
          cur.staticKids.set(seg, next);
        }
        cur = next;
      }
    }
    cur.handler = handler;
  }

  match(path: string): { handler: string; params: Record<string, string> } | null {
    const segs = path.split("/").filter((s) => s.length > 0);
    const params: Record<string, string> = {};
    let cur: RouteNode = this.root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const sk = cur.staticKids.get(seg);
      if (sk) {
        cur = sk;
      } else if (cur.paramKid && cur.paramName) {
        params[cur.paramName] = seg;
        cur = cur.paramKid;
      } else if (cur.wildcardHandler && cur.wildcardName) {
        params[cur.wildcardName] = segs.slice(i).join("/");
        return { handler: cur.wildcardHandler, params };
      } else {
        return null;
      }
    }
    return cur.handler ? { handler: cur.handler, params } : null;
  }
}

const r = new Router();
r.add("/api/v1/users", "listUsers");
r.add("/api/v1/users/:id/posts/:postId", "getUserPost");
r.add("/static/*filepath", "serveAsset");

return {
  list: r.match("/api/v1/users"),
  post: r.match("/api/v1/users/u42/posts/p99"),
  asset: r.match("/static/img/icons/logo.svg"),
  miss: r.match("/api/v2/unknown"),
};
