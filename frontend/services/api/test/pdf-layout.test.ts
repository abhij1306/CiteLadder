import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { create as createFont } from 'fontkit';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it, vi } from 'vitest';

import { pdfText } from './pdf-text.ts';
import { PdfReport } from '../src/documents/pdf.ts';
import { policy } from '../src/config.ts';
import { PdfDraft } from '../src/documents/pdf-draft.ts';

const INTER = createRequire(import.meta.url).resolve(
  '@fontsource/inter/files/inter-latin-400-normal.woff',
);
const words = (count: number) =>
  Array.from({ length: count }, (_, index) => `w${String(index + 1).padStart(3, '0')}`);
const WORD = /w\d{3}/u;

async function pages(bytes: Uint8Array) {
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false });
  const document = await task.promise;
  try {
    return await Promise.all(
      Array.from({ length: document.numPages }, async (_, index) => {
        const content = await (await document.getPage(index + 1)).getTextContent();
        return content.items.flatMap((item) =>
          'str' in item && item.str.trim() ? [{ text: item.str, y: item.transform[5] ?? 0 }] : [],
        );
      }),
    );
  } finally {
    await task.destroy();
  }
}

async function expectPaginated(report: PdfReport, expected: readonly string[]) {
  const printed = await pages(await report.save());
  expect(printed.length).toBeGreaterThan(1);
  const body = printed.flatMap((items) =>
    items.filter((item) => item.y >= 40 || WORD.test(item.text)),
  );
  for (const item of body) expect(item.y).toBeGreaterThanOrEqual(60);
  expect(body.flatMap((item) => item.text.match(/w\d{3}/gu) ?? [])).toEqual(expected);
}

describe('PDF blocks taller than a page', () => {
  const long = words(120);
  const text = long.join('\n');

  it('continues a note on the next page', async () => {
    const report = await PdfReport.create({ title: 'Note' });
    report.note(text);
    await expectPaginated(report, long);
  });

  it('continues a callout on the next page', async () => {
    const report = await PdfReport.create({ title: 'Callout' });
    report.callout({ eyebrow: 'Next action', title: 'Fix the pricing page', detail: text });
    await expectPaginated(report, long);
  });

  it('continues a ranked item on the next page', async () => {
    const report = await PdfReport.create({ title: 'Ranked' });
    report.ranked([{ rank: '1', title: 'Fix the pricing page', detail: text, tag: null }]);
    await expectPaginated(report, long);
  });

  it('continues a paragraph fact and a chip fact on the next page', async () => {
    const chips = words(60).map((word) => `${word} ${'chip '.repeat(14)}`.trim());
    const report = await PdfReport.create({ title: 'Facts' });
    report.facts([
      { label: 'Positioning', value: text },
      { label: 'Offerings', value: chips },
    ]);
    await expectPaginated(report, [...long, ...words(60)]);
  });

  it('shapes a line once for finding, placing and drawing it', async () => {
    const report = await PdfReport.create({ title: 'Shaping' });
    const shaped = vi.spyOn(Object.getPrototypeOf(createFont(await readFile(INTER))), 'layout');
    const texts = () => shaped.mock.calls.map(([text]) => text);
    report.table({
      columns: [{ header: 'Brand', width: 1, align: 'right' }],
      rows: [['Tree Runner'], ['Tree Dasher'], ['Tree Runner']],
    });
    await report.save();
    expect(texts()).toContain('Tree Runner');
    expect(new Set(texts()).size).toBe(texts().length);
    shaped.mockRestore();
  });

  it('renders a large report off the request thread with the same pages', async () => {
    const paragraph = 'Comfortable shoes made from natural materials for everyday wear. '.repeat(
      70,
    );
    const draft = new PdfDraft();
    draft.cover({ eyebrow: 'Overview', title: 'Acme', lines: ['acme.example'] });
    draft.text(paragraph);
    const direct = await PdfReport.create({ title: 'Acme', footer: 'Acme' });
    direct.cover({ eyebrow: 'Overview', title: 'Acme', lines: ['acme.example'] });
    direct.text(paragraph);
    const expected = await pdfText(await direct.save());
    const limits = policy.projects.overview_report_render;
    const inline = limits.off_thread_min_bytes;
    limits.off_thread_min_bytes = 0;
    const create = vi.spyOn(PdfReport, 'create');
    const pages = await pdfText(await draft.save({ title: 'Acme', footer: 'Acme' }, 'pdf'));
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
    limits.off_thread_min_bytes = inline;
    expect(pages).toEqual(expected);
  });
});
