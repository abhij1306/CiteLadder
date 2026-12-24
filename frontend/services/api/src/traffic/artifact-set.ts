const BITS = 32;

function bitCount(word: number) {
  let count = 0;
  for (let rest = word; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

export class ArtifactIndex {
  private readonly positions = new Map<string, number>();
  private readonly ids: string[] = [];

  position(id: string): number {
    const known = this.positions.get(id);
    if (known !== undefined) return known;
    this.positions.set(id, this.ids.length);
    this.ids.push(id);
    return this.ids.length - 1;
  }

  id(position: number): string {
    const id = this.ids[position];
    if (id === undefined) throw new Error('Expected an indexed artifact');
    return id;
  }
}

export class ArtifactSet {
  size = 0;
  private readonly index: ArtifactIndex;
  private words: number[] = [];
  private first = 0;

  constructor(index: ArtifactIndex) {
    this.index = index;
  }

  get wordCount() {
    return this.words.length;
  }

  add(id: string) {
    this.mark(this.index.position(id));
  }

  union(other: ArtifactSet): ArtifactSet {
    if (other.size === 0) return this;
    if (this.size === 0) return other;
    const all = new ArtifactSet(this.index);
    all.first = Math.min(this.first, other.first);
    const end = Math.max(this.first + this.words.length, other.first + other.words.length);
    all.words = Array.from(
      { length: end - all.first },
      (_, i) => this.word(all.first + i) | other.word(all.first + i),
    );
    all.size = all.words.reduce((sum, word) => sum + bitCount(word), 0);
    return all;
  }

  *[Symbol.iterator](): Generator<string> {
    for (const [offset, word] of this.words.entries())
      for (let bit = 0; bit < BITS; bit++)
        if (word & (1 << bit)) yield this.index.id((this.first + offset) * BITS + bit);
  }

  private word(at: number) {
    return this.words[at - this.first] ?? 0;
  }

  private mark(position: number) {
    const word = Math.floor(position / BITS);
    if (this.words.length === 0) this.first = word;
    if (word < this.first || word >= this.first + this.words.length) this.cover(word);
    const offset = word - this.first;
    const held = this.words[offset] ?? 0;
    const next = held | (1 << (position % BITS));
    if (next === held) return;
    this.words[offset] = next;
    this.size += 1;
  }

  private cover(word: number) {
    const start = Math.min(this.first, word);
    const end = Math.max(this.first + this.words.length, word + 1);
    this.words = Array.from({ length: end - start }, (_, i) => this.word(start + i));
    this.first = start;
  }
}
