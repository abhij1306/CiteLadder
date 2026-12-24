import { policy } from '../config.ts';
import { heavyWorkTurns } from '../http/work-turns.ts';
import { computeOffThread } from '../workers/compute-thread.ts';
import {
  PdfReport,
  type Callout,
  type Cover,
  type Fact,
  type RankedItem,
  type Stat,
  type Table,
  type TextOptions,
} from './pdf.ts';

type Parts = {
  cover: Cover;
  heading: string;
  text: { text: string; options: TextOptions };
  note: string;
  callout: Callout;
  stats: readonly Stat[];
  table: Table;
  ranked: readonly RankedItem[];
  facts: readonly Fact[];
};
type Part<K extends keyof Parts = keyof Parts> = {
  [Key in K]: { kind: Key; value: Parts[Key] };
}[K];
export type DraftedPdf = Readonly<{ title: string; footer: string; parts: readonly Part[] }>;

const limits = policy.projects.overview_report_render;
const renders: { [Key in keyof Parts]: (report: PdfReport, value: Parts[Key]) => void } = {
  cover: (report, value) => report.cover(value),
  heading: (report, value) => report.heading(value),
  text: (report, { text, options }) => report.text(text, options),
  note: (report, value) => report.note(value),
  callout: (report, value) => report.callout(value),
  stats: (report, value) => report.stats(value),
  table: (report, value) => report.table(value),
  ranked: (report, value) => report.ranked(value),
  facts: (report, value) => report.facts(value),
};
const render = <K extends keyof Parts>(report: PdfReport, { kind, value }: Part<K>) =>
  renders[kind](report, value);

export async function renderDraft({ title, footer, parts }: DraftedPdf): Promise<Uint8Array> {
  const report = await PdfReport.create({ title, footer });
  for (const part of parts) render(report, part);
  return report.save();
}

export class PdfDraft {
  private readonly parts: Part[] = [];

  cover(value: Cover): void {
    this.parts.push({ kind: 'cover', value });
  }
  heading(value: string): void {
    this.parts.push({ kind: 'heading', value });
  }
  text(text: string, options: TextOptions = {}): void {
    this.parts.push({ kind: 'text', value: { text, options } });
  }
  note(value: string): void {
    this.parts.push({ kind: 'note', value });
  }
  callout(value: Callout): void {
    this.parts.push({ kind: 'callout', value });
  }
  stats(value: readonly Stat[]): void {
    this.parts.push({ kind: 'stats', value });
  }
  table(value: Table): void {
    this.parts.push({ kind: 'table', value });
  }
  ranked(value: readonly RankedItem[]): void {
    this.parts.push({ kind: 'ranked', value });
  }
  facts(value: readonly Fact[]): void {
    this.parts.push({ kind: 'facts', value });
  }

  async save(
    document: Readonly<{ title: string; footer: string }>,
    workspaceId: string,
  ): Promise<Uint8Array> {
    const drafted = { ...document, parts: this.parts };
    if (Buffer.byteLength(JSON.stringify(drafted)) < limits.off_thread_min_bytes)
      return renderDraft(drafted);
    return heavyWorkTurns.run(workspaceId, (signal) =>
      computeOffThread<Uint8Array>(new URL('./pdf-thread.ts', import.meta.url), drafted, {
        memoryMb: limits.memory_mb,
        timeoutMs: limits.timeout_ms,
        signal,
      }),
    );
  }
}
