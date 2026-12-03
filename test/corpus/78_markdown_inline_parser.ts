// 78. Inline Markdown to HTML Renderer (**bold**, *italic*, `code`, [text](url))
function renderInlineMarkdown(src: string): string {
  let out: string = "";
  let i: number = 0;
  const n: number = src.length;
  while (i < n) {
    if (src[i] === "`") {
      const end: number = src.indexOf("`", i + 1);
      if (end > i) {
        out += "<code>" + src.slice(i + 1, end) + "</code>";
        i = end + 1;
        continue;
      }
    }
    if (src[i] === "*" && i + 1 < n && src[i + 1] === "*") {
      const end: number = src.indexOf("**", i + 2);
      if (end > i + 1) {
        out += "<strong>" + renderInlineMarkdown(src.slice(i + 2, end)) + "</strong>";
        i = end + 2;
        continue;
      }
    }
    if (src[i] === "*") {
      const end: number = src.indexOf("*", i + 1);
      if (end > i) {
        out += "<em>" + src.slice(i + 1, end) + "</em>";
        i = end + 1;
        continue;
      }
    }
    if (src[i] === "[") {
      const closeB: number = src.indexOf("]", i + 1);
      if (closeB > i && closeB + 1 < n && src[closeB + 1] === "(") {
        const closeP: number = src.indexOf(")", closeB + 2);
        if (closeP > closeB + 1) {
          const label: string = src.slice(i + 1, closeB);
          const href: string = src.slice(closeB + 2, closeP);
          out += `<a href="${href}">${label}</a>`;
          i = closeP + 1;
          continue;
        }
      }
    }
    out += src[i];
    i += 1;
  }
  return out;
}

const sample: string = "Run **Exocomp `v0.9`** with *zero caps* via [docs](https://exocomp.dev)!";
return renderInlineMarkdown(sample);
