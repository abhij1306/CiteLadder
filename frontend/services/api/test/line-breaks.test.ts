import { describe, expect, it } from 'vitest';

import { LineBreaker, type Type } from '../src/documents/line-breaks.ts';

const type: Type = { size: 10, style: 'text' };
const MARK = '\u0308';
const em = (character: string) => {
  if (character === MARK) return 0;
  if (character === '漢') return 4;
  return 'il .,'.includes(character) ? 0.25 : 0.6;
};

function counted() {
  const seen = { characters: 0, measures: 0 };
  const breaker = new LineBreaker((text, { size }) => {
    seen.characters += text.length;
    seen.measures++;
    const kerned = text.split('To').length - 1;
    return size * ([...text].reduce((total, character) => total + em(character), 0) - kerned * 0.1);
  });
  return { breaker, seen };
}

describe('line breaking', () => {
  it('fills each line, breaks a long word at the edge and keeps blank lines', () => {
    const { breaker } = counted();
    expect(breaker.wrap('one two three\r\n\r\nabcdefghijkl To To To', type, 48)).toEqual([
      'one two',
      'three',
      '',
      'abcdefgh',
      'ijkl To To',
      'To',
    ]);
  });
  it('cuts a label to the longest start that fits with its ellipsis', () => {
    const { breaker } = counted();
    expect(breaker.fit('Tree Runner', type, 80)).toBe('Tree Runner');
    expect(breaker.fit('Tree Runner for wide feet', type, 80)).toBe('Tree Runner f…');
  });
  it('measures a bounded amount of text for a long label and for characters without width', () => {
    const { breaker, seen } = counted();
    breaker.fit('漢'.repeat(4000), type, 380);
    expect(seen.characters).toBeLessThan(1000);
    const word = `a${MARK.repeat(3999)}`;
    const lines = breaker.wrap(word, type, 380);
    expect(lines.join('')).toBe(word);
    expect(lines).toHaveLength(4);
    expect(seen.characters).toBeLessThan(2000);
  });
  it('finds the edge of each line of a long word in a few measurements', () => {
    const { breaker, seen } = counted();
    const lines = breaker.wrap('ab'.repeat(2000), type, 380);
    expect(lines.length).toBeGreaterThan(50);
    expect(seen.measures).toBeLessThan(lines.length * 6);
  });
});
