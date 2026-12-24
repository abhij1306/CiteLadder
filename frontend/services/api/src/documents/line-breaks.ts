import type { Style } from './pdf-brand.ts';

export type Type = Readonly<{ size: number; style: Style }>;
type Measure = (text: string, type: Type) => number;
type Range = { low: number; high: number };
type Box = Readonly<{ type: Type; width: number }>;

const LINE_CHARACTERS = 1000;
const CLEARLY_FITS = 0.75;
const CLEARLY_OVERFLOWS = 2.5;
const KERNED_CHARACTERS = 4;
const KERNED_EMS = 0.4;
const JOINING = /[\p{M}\p{Cf}]/u;

const plus = (a: Range, b: Range): Range => ({ low: a.low + b.low, high: a.high + b.high });

export class LineBreaker {
  private readonly measure: Measure;
  private readonly ems = new Map<Style, Map<string, number>>();

  constructor(measure: Measure) {
    this.measure = measure;
  }

  private advance(character: string, { size, style }: Type): Range {
    const known = this.ems.get(style) ?? new Map<string, number>();
    this.ems.set(style, known);
    const em = known.get(character) ?? this.measure(character, { size: 1, style });
    known.set(character, em);
    return { low: JOINING.test(character) ? 0 : em * size, high: em * size };
  }

  private estimate(text: string, type: Type): Range {
    let total: Range = { low: 0, high: 0 };
    for (const character of text) total = plus(total, this.advance(character, type));
    return total;
  }

  private fits(text: string, estimate: Range, { type, width }: Box): boolean {
    if (estimate.high <= width * CLEARLY_FITS) return true;
    if (estimate.low > width * CLEARLY_OVERFLOWS) return false;
    return this.measure(text, type) <= width;
  }

  private candidates(characters: readonly string[], { type, width }: Box): Range {
    let total: Range = { low: 0, high: 0 };
    let fitting = 0;
    let count = 0;
    for (const character of characters) {
      if (count === LINE_CHARACTERS || total.low > width * CLEARLY_OVERFLOWS) break;
      total = plus(total, this.advance(character, type));
      count++;
      if (total.high <= width * CLEARLY_FITS) fitting = count;
    }
    return { low: fitting, high: count };
  }

  private likelyFitting(characters: readonly string[], { type, width }: Box): number {
    let total = 0;
    let count = 0;
    for (const character of characters) {
      total += this.advance(character, type).high;
      if (total > width) return count;
      count++;
    }
    return count;
  }

  private lastFitting(
    { low, high }: Range,
    likely: number,
    fits: (count: number) => boolean,
  ): number {
    let [fitting, overflowing] = [low, high + 1];
    let next = Math.min(Math.max(likely, low + 1), high);
    let step = 1;
    while (overflowing - fitting > 1) {
      const inside = next > fitting && next < overflowing;
      const at = inside ? next : Math.floor((fitting + overflowing) / 2);
      if (fits(at)) {
        fitting = at;
        next = at + step;
      } else {
        overflowing = at;
        next = at - step;
      }
      step *= 2;
    }
    return fitting;
  }

  wrap(text: string, type: Type, width: number): string[] {
    const lines: string[] = [];
    const box = { type, width };
    const space = this.advance(' ', type);
    for (const paragraph of text.replaceAll(/\r\n?/gu, '\n').split('\n')) {
      let line = '';
      let length: Range = { low: 0, high: 0 };
      for (const word of paragraph.trim().split(/\s+/u)) {
        const extended = plus(plus(length, space), this.estimate(word, type));
        const joined = `${line} ${word}`;
        if (line && joined.length <= LINE_CHARACTERS && this.fits(joined, extended, box)) {
          line = joined;
          length = extended;
          continue;
        }
        if (line) lines.push(line);
        const broken = this.breakWord(word, box);
        line = broken.pop() ?? '';
        lines.push(...broken);
        length = this.estimate(line, type);
      }
      lines.push(line);
    }
    return lines;
  }

  private breakWord(word: string, box: Box): string[] {
    const characters = [...word];
    const parts: string[] = [];
    let start = 0;
    do {
      const rest = characters.slice(start, start + LINE_CHARACTERS);
      const widthOf = (count: number) => this.measure(rest.slice(0, count).join(''), box.type);
      const range = this.candidates(rest, box);
      let count = this.lastFitting(
        range,
        this.likelyFitting(rest, box),
        (next) => widthOf(next) <= box.width,
      );
      const slack = count > range.low + 1 ? box.width - widthOf(count) : 0;
      let removed = -KERNED_EMS * box.type.size;
      const near: number[] = [];
      for (
        let next = count - 1;
        next >= Math.max(range.low + 1, count - KERNED_CHARACTERS);
        next--
      ) {
        removed += this.advance(rest[next] ?? '', box.type).low;
        if (removed < slack) near.unshift(next);
      }
      for (const next of near) if (next < count && widthOf(next) > box.width) count = next - 1;
      count = Math.max(1, count);
      parts.push(rest.slice(0, count).join(''));
      start += count;
    } while (start < characters.length);
    return parts;
  }

  fit(text: string, type: Type, width: number): string {
    if (
      text.length <= LINE_CHARACTERS &&
      this.fits(text, this.estimate(text, type), { type, width })
    )
      return text;
    const characters = [...text];
    const cut = (count: number) => characters.slice(0, count).join('');
    const fits = (count: number) => this.measure(`${cut(count)}…`, type) <= width;
    const { high } = this.candidates(characters, { type, width });
    const likely = this.likelyFitting(characters.slice(0, high), { type, width });
    let count = this.lastFitting({ low: 0, high }, likely, fits);
    for (let next = Math.min(count + KERNED_CHARACTERS, high); next > count; next--)
      if (fits(next)) count = next;
    return `${cut(count).trimEnd()}…`;
  }
}
