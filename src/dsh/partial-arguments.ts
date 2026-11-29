/** Decode a string field even while the model is still streaming its JSON value. */
export function partialStringArgument(raw: string, fields: readonly string[]): string | undefined {
  // Tokenize strings so text inside a generated document cannot masquerade as a key.
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '"') continue;
    const start = i++;
    while (i < raw.length && raw[i] !== '"') { if (raw[i] === '\\') i++; i++; }
    if (i >= raw.length) return undefined;
    let key: string;
    try { key = JSON.parse(raw.slice(start, i + 1)); } catch { continue; }
    const tail = raw.slice(i + 1).match(/^\s*:\s*"/);
    if (!tail || !fields.includes(key)) continue;
    let result = '';
    for (let j = i + 1 + tail[0].length; j < raw.length; j++) {
      const ch = raw[j];
      if (ch === '"') return result;
      if (ch !== '\\') { result += ch; continue; }
      const escaped = raw[++j];
      if (escaped === undefined) return result;
      if (escaped === 'u') {
        const code = raw.slice(j + 1, j + 5);
        if (!/^[0-9a-f]{4}$/i.test(code)) return result;
        result += String.fromCharCode(parseInt(code, 16)); j += 4;
      } else {
        const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
        result += escapes[escaped] ?? escaped;
      }
    }
    return result;
  }
  return undefined;
}
