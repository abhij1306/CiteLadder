import type { AnalyticsSelection } from '@citeladder/contracts/mcp-app';
import { ABSENCE_MARK, availabilityLabel, type DataAvailabilityState } from '@/lib/format';
import { el } from './dom';
import { readMissing } from './evidence';
import { attempt } from './read';

export function scopeLabel(selection: AnalyticsSelection) {
  const parts = [
    selection.engine,
    selection.cohort === 'core' ? null : `${selection.cohort} prompts`,
  ];
  return parts.filter(Boolean).join(' · ');
}

export type PanelLink = Readonly<{ href: string; open: (url: string) => void }>;
type Part = Node | string | number | null | false;

const LINK_FACE =
  'text-label font-sans text-ink focus-ring press relative inline-flex shrink-0 items-center justify-center gap-2 rounded-control whitespace-nowrap no-underline pointer-coarse:min-h-control-coarse min-h-control-md px-control-x face border border-transparent';

function openLink(link: PanelLink) {
  const anchor = el(
    'a',
    {
      href: link.href,
      target: '_blank',
      rel: 'noreferrer',
      'data-button-variant': 'secondary',
      class: LINK_FACE,
    },
    'Open in CiteLadder',
  );
  anchor.addEventListener('click', (event) => {
    event.preventDefault();
    link.open(link.href);
  });
  return el('div', {}, anchor);
}

export function panel(
  { title, meta, link }: Readonly<{ title: string; meta?: string; link?: PanelLink }>,
  ...parts: Part[]
) {
  return el(
    'main',
    { class: 'grid gap-loose p-4' },
    el(
      'div',
      { class: 'flex min-w-0 items-baseline flex-wrap gap-item' },
      el('h1', { class: 'text-heading font-sans text-ink' }, title),
      meta ? el('span', { class: 'text-caption font-sans text-ink-2' }, meta) : null,
    ),
    ...parts,
    link ? openLink(link) : null,
  );
}

export function figures(items: readonly { label: string; value: Node | string | number }[]) {
  return el(
    'dl',
    { 'data-columns': 'two', class: 'grid min-w-0 grid-cols-2 gap-loose items-stretch' },
    ...items.map((item) =>
      el(
        'div',
        { class: 'grid gap-tight' },
        el('dt', { class: 'text-body font-sans text-ink-2' }, item.label),
        el('dd', { class: 'text-figure font-figure tabular-nums text-ink' }, item.value),
      ),
    ),
  );
}

export function note(message: string, alert = false) {
  return el(
    'p',
    { class: 'text-body font-sans text-ink-2', role: alert ? 'alert' : undefined },
    message,
  );
}

const block = (size: string) =>
  el('span', { class: `bg-rule rounded-mark block max-w-full ${size}` });

export function loadingPanel(label: string) {
  const figure = () => el('div', { class: 'grid gap-tight' }, block('h-4 w-32'), block('h-8 w-16'));
  const row = () =>
    el(
      'div',
      { class: 'h-row flex items-center justify-between gap-item' },
      block('h-4 w-1/2'),
      block('h-4 w-12'),
    );
  return el(
    'main',
    { class: 'grid gap-loose p-4', 'aria-busy': 'true' },
    el('h1', { class: 'sr-only' }, 'CiteLadder'),
    el('p', { class: 'sr-only', role: 'status' }, label),
    el(
      'div',
      { 'aria-hidden': 'true', class: 'grid gap-loose' },
      block('h-5 w-40'),
      el('div', { class: 'grid grid-cols-2 gap-loose' }, figure(), figure()),
      el('div', { class: 'grid' }, row(), row(), row()),
    ),
  );
}

export function absence(state: DataAvailabilityState) {
  const word = availabilityLabel(state);
  return el(
    'span',
    { 'data-absence': state, title: word, class: 'font-plain text-faint whitespace-nowrap' },
    el('span', { 'aria-hidden': 'true' }, ABSENCE_MARK),
    el('span', { class: 'sr-only' }, word),
  );
}

const missingText = {
  no_completed_run:
    'No completed measurement yet. Run a measurement in CiteLadder, then ask again.',
  metrics_pending:
    'The latest measurement has finished and its results are still being prepared. Check back shortly.',
  no_measured_runs: 'No measured runs in this window.',
  no_site_snapshot: 'No Site Health crawl yet. Start a crawl in CiteLadder, then ask again.',
} as const;

export function unavailable(evidence: unknown, subject: string) {
  const missing = attempt(readMissing, evidence);
  return missing
    ? note(missingText[missing.reason])
    : note(`${subject} evidence is unavailable. Ask again, or open it in CiteLadder.`, true);
}
