const MAX_JSON_DEPTH = 64;

// Validate JSON grammar first. Then check decoded key names within each object,
// since JSON.parse keeps only the last occurrence of a repeated key.
export function parseStrictJson(text) {
  const body = JSON.parse(text);
  const containers = [];
  for (const [token, string, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}\[\]]/gsu)) {
    if (token === "{" || token === "[") {
      if (containers.length === MAX_JSON_DEPTH) throw new SyntaxError("JSON nesting limit");
      containers.push(token === "{" ? new Set() : null);
    } else if (token === "}" || token === "]") {
      containers.pop();
    } else if (colon) {
      const keys = containers.at(-1);
      const key = JSON.parse(string);
      if (keys.has(key)) throw new SyntaxError("Duplicate JSON key");
      keys.add(key);
    }
  }
  return body;
}
