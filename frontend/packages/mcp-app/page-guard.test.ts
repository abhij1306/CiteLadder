import { describe, expect, it } from 'vitest';
import { refusedText, unstyledClasses } from './page-guard';

describe('MCP page guard', () => {
  it.each([
    ['@supports (not (-webkit-appearance: -apple-pay-button)) {', true],
    ['input:is(:autofill) { color: inherit; }', true],
    ['const body = await fetch(url);', true],
    ['root.innerHTML = markup;', true],
    ['<input name="number">', true],
    ['const run = new Function(body);', true],
    ['const number = card.CVC;', true],
    ['.striped { background: var(--color-well); }', false],
    ['function panel(title) { return el("main", {}, title); }', false],
    ['--text-color-ink-placeholder: var(--ramp-grey-63_3);', false],
  ])('reads %j as refused: %j', (line, refused) => {
    expect(refusedText(`<style>\n${line}\n</style>`)).toEqual(refused ? [`2: ${line}`] : []);
  });
  it('names a class that the stylesheet does not define, and leaves other text alone', () => {
    const styles =
      '.grid { display: grid; }\n.gap-0\\.5 { gap: 2px; }\n.pointer-coarse\\:h-row { height: 44px; }';
    const code = [
      'el("div", { class: "grid gap-0.5 pointer-coarse:h-row" });',
      'el("div", { class: "grid gap-loos" });',
      'el("p", {}, "No measured runs in this window.");',
      'el("svg", { class: `grid ${tone} strok-data-you` });',
      'notify("ui/notifications/initialized");',
      'el("path", { class: "strok-lone" });',
      'const tone = "grid strok-loose";',
    ].join('\n');
    expect(unstyledClasses({ code, styles })).toEqual([
      'gap-loos',
      'strok-data-you',
      'strok-lone',
      'strok-loose',
    ]);
  });
});
