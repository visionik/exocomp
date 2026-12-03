// Real-world TS Corpus #54: Streaming HTML/XML Tokenizer with Attribute & Entity Decoding
interface HtmlToken {
  type: "open" | "close" | "self" | "text";
  name?: string;
  attrs?: Record<string, string>;
  value?: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function tokenizeHtml(input: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    if (input[i] === "<") {
      const end = input.indexOf(">", i + 1);
      if (end < 0) break;
      let inner = input.slice(i + 1, end).trim();
      if (inner.startsWith("/")) {
        tokens.push({ type: "close", name: inner.slice(1).trim().toLowerCase() });
      } else {
        const selfClose = inner.endsWith("/");
        if (selfClose) inner = inner.slice(0, inner.length - 1).trim();
        const sp = inner.search(/\s/);
        const name = (sp < 0 ? inner : inner.slice(0, sp)).toLowerCase();
        const attrPart = sp < 0 ? "" : inner.slice(sp + 1);
        const attrs: Record<string, string> = {};
        const reAttr = /([a-zA-Z_-]+)="([^"]*)"/g;
        let m = reAttr.exec(attrPart);
        while (m !== null) {
          attrs[m[1]] = decodeEntities(m[2]);
          m = reAttr.exec(attrPart);
        }
        tokens.push({ type: selfClose ? "self" : "open", name, attrs });
      }
      i = end + 1;
    } else {
      const next = input.indexOf("<", i);
      const raw = next < 0 ? input.slice(i) : input.slice(i, next);
      const cleaned = decodeEntities(raw).trim();
      if (cleaned.length > 0) tokens.push({ type: "text", value: cleaned });
      i = next < 0 ? n : next;
    }
  }
  return tokens;
}

const doc = '<div id="main" data-x="1 &amp; 2"><img src="a.png" /><span>Hello &lt;TS&gt;!</span></div>';
const toks = tokenizeHtml(doc);
return {
  count: toks.length,
  types: toks.map((t) => t.type),
  divId: toks[0].attrs?.id,
  divX: toks[0].attrs?.["data-x"],
  text: toks[3].value,
};
