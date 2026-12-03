// 08: RFC-4180 CSV parser with quoted fields, escaped quotes, and header projection
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        cur += ch;
        i += 1;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        i += 1;
      } else if (ch === ",") {
        fields.push(cur);
        cur = "";
        i += 1;
      } else {
        cur += ch;
        i += 1;
      }
    }
  }
  fields.push(cur);
  return fields;
}

const csv = [
  'id,name,note,score',
  '1,"Ada, Lovelace","Said ""hello""",98',
  '2,Grace Hopper,Compiler pioneer,99',
  '3,"Alan ""Turing""",Enigma,97',
].join("\n");

const lines = csv.split("\n");
const headers = parseCsvLine(lines[0]);
const records = lines.slice(1).map((ln) => {
  const vals = parseCsvLine(ln);
  const row: any = {};
  for (let i = 0; i < headers.length; i++) {
    row[headers[i]] = vals[i];
  }
  return row;
});

return records;
