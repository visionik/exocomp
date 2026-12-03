// 25: Recursive-descent arithmetic expression parser & evaluator with variables
function evalExpr(src: string, env: Record<string, number>): number {
  let pos = 0;

  function skipWs(): void {
    while (pos < src.length && src[pos] === " ") pos += 1;
  }

  function parsePrimary(): number {
    skipWs();
    if (src[pos] === "(") {
      pos += 1;
      const v = parseAdd();
      skipWs();
      if (src[pos] === ")") pos += 1;
      return v;
    }
    if (src[pos] === "-") {
      pos += 1;
      return -parsePrimary();
    }
    const ch = src.charCodeAt(pos);
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      const st = pos;
      while (pos < src.length) {
        const c = src.charCodeAt(pos);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) pos += 1;
        else break;
      }
      return env[src.slice(st, pos)] ?? 0;
    }
    const st = pos;
    while (pos < src.length && src.charCodeAt(pos) >= 48 && src.charCodeAt(pos) <= 57) pos += 1;
    return parseInt(src.slice(st, pos), 10);
  }

  function parseMul(): number {
    let left = parsePrimary();
    while (true) {
      skipWs();
      if (src[pos] === "*") {
        pos += 1;
        left = left * parsePrimary();
      } else if (src[pos] === "/") {
        pos += 1;
        left = left / parsePrimary();
      } else {
        break;
      }
    }
    return left;
  }

  function parseAdd(): number {
    let left = parseMul();
    while (true) {
      skipWs();
      if (src[pos] === "+") {
        pos += 1;
        left = left + parseMul();
      } else if (src[pos] === "-") {
        pos += 1;
        left = left - parseMul();
      } else {
        break;
      }
    }
    return left;
  }

  return parseAdd();
}

const env = { x: 10, y: 4, z: 3 };
return [
  evalExpr("2 + 3 * 4", env),
  evalExpr("(x + y) * z - 2", env),
  evalExpr("-x + (y * 10) / 2", env),
];
