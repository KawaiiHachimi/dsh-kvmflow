import { memo, type ReactNode } from 'react';

// Presentation only: the Host parser remains the authority for validity. Keep
// incomplete scalars visible as the user types. Never interpolate YAML as HTML.
type Tone = 'key' | 'string' | 'value' | 'literal' | 'symbol' | 'template' | 'comment';

export function highlightYaml(source: string): ReactNode[] {
  const output: ReactNode[] = [];
  const add = (text: string, tone?: Tone) => {
    if (text) output.push(tone ? <span key={output.length} className={`kf-token-${tone}`}>{text}</span> : text);
  };
  const scalar = (text: string, tone: Tone) => {
    let cursor = 0;
    for (const match of text.matchAll(/\{\{[^{}\n]*\}\}/g)) {
      add(text.slice(cursor, match.index), tone);
      add(match[0], 'template');
      cursor = match.index + match[0].length;
    }
    add(text.slice(cursor), tone);
  };
  let blockIndent: number | undefined;
  const lines = source.split('\n');
  for (const [index, line] of lines.entries()) {
    if (index) add('\n');
    const indent = line.search(/\S/);
    if (indent < 0) { add(line); continue; }
    if (blockIndent !== undefined && indent > blockIndent) { scalar(line, 'string'); continue; }
    blockIndent = undefined;
    let pos = indent, depth = 0, keyPosition = true, keyColumn = indent;
    add(line.slice(0, pos));
    const delimiter = (i: number) => line[i] === ':' && (depth > 0 || !line[i+1] || /\s/.test(line[i+1]));
    const comment = (i: number) => line[i] === '#' && (i === 0 || /\s/.test(line[i-1]));
    while (pos < line.length) {
      const ch = line[pos];
      if (comment(pos)) { add(line.slice(pos), 'comment'); break; }
      if (/\s/.test(ch)) { add(ch); pos++; continue; }
      if (!depth && (ch === '|' || ch === '>')) {
        const header = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?=\s*(?:#.*)?$)/.exec(line.slice(pos));
        if (header) {
          // For "- text: |" the sibling keys start at the text column, not the dash.
          const offset = Number(header[0].match(/[1-9]/)?.[0] ?? 1);
          blockIndent = keyColumn + offset - 1;
          add(header[0], 'symbol'); pos += header[0].length; continue;
        }
      }
      const template = line.startsWith('{{',pos);
      if (!template && ('[]{}'.includes(ch) || (depth && ch === ',') || delimiter(pos) ||
          (ch === '-' && (pos+1 === line.length || /\s/.test(line[pos+1]))))) {
        if ('[{'.includes(ch)) depth++;
        if (']}'.includes(ch)) depth = Math.max(0, depth - 1);
        keyPosition = ch === '{' || ch === ',' || ch === '-';
        add(ch, 'symbol'); pos++; continue;
      }
      const start = pos;
      const quoted = ch === '"' || ch === "'";
      if (quoted) {
        pos++;
        while (pos < line.length) {
          const char = line[pos++];
          if (char === '\\' && ch === '"' && pos < line.length) pos++;
          else if (char === ch) {
            if (ch === "'" && line[pos] === ch) pos++;
            else break;
          }
        }
      } else {
        while (pos < line.length) {
          if (line.startsWith('{{', pos)) {
            const close = line.indexOf('}}',pos+2);
            pos = close < 0 ? line.length : close + 2;
          } else if (comment(pos) || (keyPosition && delimiter(pos)) || (depth && ',]}'.includes(line[pos]))) break;
          else pos++;
        }
      }
      const text = line.slice(start,pos);
      const key = keyPosition && delimiter(pos);
      if (key && !depth) keyColumn = start;
      const literal = /^(?:true|false|null|~|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)$/i.test(text.trim());
      scalar(text, key ? 'key' : quoted ? 'string' : literal ? 'literal' : 'value');
      keyPosition = false;
    }
  }
  return output;
}

export const HighlightedYaml = memo(function HighlightedYaml({value}: {value: string}) {
  return <>{highlightYaml(value)}</>;
});
