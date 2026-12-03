// 21: Mustache-style {{path}} template engine with HTML escaping
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function lookupPath(ctx: any, path: string): string {
  const parts = path.split(".");
  let cur: any = ctx;
  for (let i = 0; i < parts.length; i++) {
    if (cur === null || cur === undefined) return "";
    cur = cur[parts[i]];
  }
  return cur === undefined || cur === null ? "" : String(cur);
}

function renderTemplate(tmpl: string, ctx: any): string {
  let out = "";
  let i = 0;
  while (i < tmpl.length) {
    const open = tmpl.indexOf("{{", i);
    if (open < 0) {
      out += tmpl.slice(i);
      break;
    }
    out += tmpl.slice(i, open);
    const close = tmpl.indexOf("}}", open + 2);
    if (close < 0) {
      out += tmpl.slice(open);
      break;
    }
    const key = tmpl.slice(open + 2, close).trim();
    out += escapeHtml(lookupPath(ctx, key));
    i = close + 2;
  }
  return out;
}

const html = renderTemplate(
  "<h1>Hello, {{ user.name }}!</h1><p>Bio: {{ user.bio }}</p>",
  { user: { name: "Ada", bio: "Loves <wasm> & \"types\"" } },
);

return html;
