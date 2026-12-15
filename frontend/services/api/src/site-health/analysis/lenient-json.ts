const ESCAPES: Record<string, string> = {
  '\n': String.raw`\n`,
  '\r': String.raw`\r`,
  '\t': String.raw`\t`,
};
const escaped = (char: string) =>
  ESCAPES[char] ?? String.raw`\u` + (char.codePointAt(0) ?? 0).toString(16).padStart(4, '0');
const LEADING_ZERO = /^-?0\d/u;
const NUMBER_CHAR = /[-+.\deE]/u;
const CLOSING_AHEAD = /\s*[\]}]/uy;
const closesNext = (body: string, from: number) => {
  CLOSING_AHEAD.lastIndex = from;
  return CLOSING_AHEAD.test(body);
};

type Chunk = { text: string; end: number };

function stringChunk(body: string, start: number): Chunk {
  let text = '"';
  let index = start + 1;
  for (; index < body.length; index++) {
    const char = body.charAt(index);
    if (char === '\\') text += char + body.charAt(++index);
    else if (char === '"') return { text: text + char, end: index + 1 };
    else text += char < ' ' ? escaped(char) : char;
  }
  return { text, end: index };
}

function numberChunk(body: string, start: number): Chunk {
  let end = start + 1;
  while (end < body.length && NUMBER_CHAR.test(body.charAt(end))) end++;
  const token = body.slice(start, end);
  return { text: LEADING_ZERO.test(token) ? `"${token}"` : token, end };
}

const startsNumber = (char: string) => char === '-' || (char >= '0' && char <= '9');

function repaired(body: string): string {
  let out = '';
  let index = 0;
  while (index < body.length) {
    const char = body.charAt(index);
    let chunk: Chunk = { text: char, end: index + 1 };
    if (char === '"') chunk = stringChunk(body, index);
    else if (startsNumber(char)) chunk = numberChunk(body, index);
    else if (char === ',' && closesNext(body, index + 1)) chunk = { text: '', end: index + 1 };
    out += chunk.text;
    index = chunk.end;
  }
  return out;
}

export function lenientJson(body: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    try {
      return { ok: true, value: JSON.parse(repaired(body)) };
    } catch {
      return { ok: false };
    }
  }
}
