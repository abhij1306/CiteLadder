import { describe, expect, it } from 'vitest';

import { CategoryForest } from '../src/commerce/category-forest.ts';

describe('moving categories', () => {
  it('answers thousands of moves in a tree tens of thousands of levels deep', () => {
    const depth = 50_000;
    const levels = Array.from({ length: depth }, (_, at) => `level ${at}`);
    const forest = new CategoryForest(
      new Map(levels.map((id, at) => [id, at ? levels[at - 1]! : null])),
    );
    const half = Array.from({ length: depth / 2 }, (_, at) => at);
    const upward = half.filter((at) => forest.move(levels[at]!, levels[depth - 1 - at]!));
    const downward = half.filter((at) => forest.move(levels[depth - 1 - at]!, levels[at]!));
    expect(upward).toEqual([]);
    expect(downward).toHaveLength(depth / 2 - 1);
  });

  it('refuses a move into the own subtree and keeps the earlier parent then', () => {
    const forest = new CategoryForest(
      new Map([
        ['home', null],
        ['lights', 'home'],
        ['desk', 'lights'],
        ['garden', null],
      ]),
    );
    expect(forest.move('lights', 'desk')).toBe(false);
    expect(forest.move('home', 'desk')).toBe(false);
    expect(forest.move('desk', 'garden')).toBe(true);
    expect(forest.move('desk', 'garden')).toBe(false);
    expect(forest.move('home', 'desk')).toBe(true);
    expect(forest.move('garden', 'lights')).toBe(false);
  });

  it('works with stored categories that already form a loop, and can open it', () => {
    const forest = new CategoryForest(
      new Map([
        ['a', 'c'],
        ['b', 'a'],
        ['c', 'b'],
        ['self', 'self'],
        ['leaf', 'b'],
        ['other', null],
      ]),
    );
    expect(forest.move('a', 'leaf')).toBe(false);
    expect(forest.move('other', 'leaf')).toBe(true);
    expect(forest.move('self', 'other')).toBe(true);
    expect(forest.move('b', 'self')).toBe(false);
    expect(forest.move('leaf', 'c')).toBe(true);
    expect(forest.move('b', 'c')).toBe(false);
  });
});
