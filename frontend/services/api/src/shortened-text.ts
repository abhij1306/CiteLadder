const CHARACTERS = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function start(text: string, max: number): string {
  let kept = '';
  for (const { segment } of CHARACTERS.segment(text)) {
    if (kept.length + segment.length >= max) break;
    kept += segment;
  }
  return kept;
}

export function shortened(line: string, max: number): string {
  return line.length <= max ? line : `${start(line, max)}…`;
}

export function shortenedAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = start(text, max);
  if (/\s/u.test(text.charAt(kept.length))) return `${kept.trimEnd()}…`;
  const words = kept.replace(/\s+\S*$/u, '');
  return `${words.length > max / 2 ? words : kept}…`;
}
