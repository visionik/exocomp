// 11: Mini Markdown-to-HTML renderer (headings, inline code, bold, italic, links, lists)
function renderInline(text: string): string {
  let out = text;
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*(.*?)\*/g, "<em>$1</em>");
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  return out;
}

function renderMarkdown(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inList = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.length === 0) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      continue;
    }
    if (line.startsWith("- ")) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${renderInline(line.slice(2))}</li>`);
    } else {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      if (line.startsWith("## ")) {
        out.push(`<h2>${renderInline(line.slice(3))}</h2>`);
      } else if (line.startsWith("# ")) {
        out.push(`<h1>${renderInline(line.slice(2))}</h1>`);
      } else {
        out.push(`<p>${renderInline(line)}</p>`);
      }
    }
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

const doc = `# Hello **Exocomp**

This runs *strict* \`TypeScript\` via [Verin](https://example.com).

## Features
- Fast **WASM**
- Linear \`RegExp\`
`;

return renderMarkdown(doc);
