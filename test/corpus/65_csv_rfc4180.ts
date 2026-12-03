// Real-world TypeScript Corpus #65: RFC 4180 CSV parser (quoted fields, escaped quotes, embedded newlines)
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        i += 1;
      } else if (ch === ",") {
        row.push(field);
        field = "";
        i += 1;
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && i + 1 < text.length && text[i + 1] === "\n") i += 2;
        else i += 1;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
        i += 1;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const sample = 'id,name,note\r\n1,"Ada, Lovelace","Said ""hello""\nline2"\r\n2,Grace,COBOL';
const parsed = parseCsv(sample);
return {
  rowCount: parsed.length,
  header: parsed[0],
  adaName: parsed[1][1],
  adaNote: parsed[1][2],
  graceNote: parsed[2][2],
};
