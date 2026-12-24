import { policy } from '../config.ts';
import { shortened } from '../shortened-text.ts';
import type { AlertDetail } from './detail.ts';

const { alerts } = policy;

const listed = (names: readonly string[], total: number) =>
  names.join(', ') + (total > names.length ? ` and ${total - names.length} more` : '');
const DOMAIN_NAME = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;

function unlinked(name: string): string {
  return name
    .replaceAll(/(?<![a-z\d+.-])([\d+.-]*)[a-z][a-z\d+.-]*:\/\//giu, '$1')
    .replaceAll(/(?<=[\p{L}\p{N}])\.(?=\p{L}{2})/gu, '[.]');
}

const competitorName = (name: string) => (DOMAIN_NAME.test(name) ? name : unlinked(name));

const givenName = (name: string) => {
  const line = name.replaceAll(/[\p{C}\s]+/gu, ' ').trim();
  return competitorName(shortened(line, alerts.name_max_chars));
};
const percent = (value: number) => `${value}%`;
const limit = (threshold: number | null, unit: string) =>
  threshold === null ? '' : ` (alert threshold: ${threshold} ${unit})`;

const RUN_NAMES = {
  audit: 'A visibility run',
  probe: 'A probe',
  customer_voice: 'A Customer voice run',
};
const RUN_LINKS = { audit: '/runs', probe: '/perception', customer_voice: '/customer-voice' };

type Change = Extract<AlertDetail, { previous: number }>;

const CHANGES = {
  visibility_drop: { lead: 'Visibility fell', format: String },
  share_of_voice_drop: { lead: 'Share of voice fell', format: percent },
  sentiment_shift: { lead: 'Negative answers about your brand rose', format: percent },
} satisfies Record<Change['kind'], { lead: string; format: (value: number) => string }>;
const ORIGINS = { probe: 'A probe', customer_voice: 'Customer voice' };
const failure = (error: string) => (error ? `: ${error}` : '.');

function changeSentence(detail: Change): string {
  const { lead, format } = CHANGES[detail.kind];
  return `${lead} from ${format(detail.previous)} to ${format(detail.current)}${limit(detail.threshold, 'points')}.`;
}

function sentence(detail: AlertDetail): string {
  if ('previous' in detail) return changeSentence(detail);
  switch (detail.kind) {
    case 'new_competitor':
      return `New competitors appeared in answers: ${listed(detail.names.map(competitorName), detail.total)}.`;
    case 'contradicted_fact':
      return `Answers contradicted your brand facts: ${listed(detail.names.map(unlinked), detail.total)}.`;
    case 'new_objection':
      return `${ORIGINS[detail.origin]} found new objections: ${listed(detail.names.map(unlinked), detail.total)}.`;
    case 'crawler_errors':
      return `On ${detail.reporting_date}, ${detail.errors} of ${detail.requests} AI crawler requests returned an error${limit(detail.threshold, '%')}.`;
    case 'log_source_stalled':
      return `Log source ${givenName(detail.source_name)} stopped sending logs (${detail.reason}).`;
    case 'run_failed':
      return `${RUN_NAMES[detail.run]} failed${failure(detail.error)}`;
    case 'crawl_failed':
      return `A Site Health crawl failed${failure(detail.error)}`;
    default: {
      const unhandled: never = detail;
      return unhandled;
    }
  }
}

function link(detail: AlertDetail): string {
  return detail.kind === 'run_failed' ? RUN_LINKS[detail.run] : alerts.rules[detail.kind].link;
}

export function alertMessage(input: {
  detail: AlertDetail;
  project: { id: string; name: string };
  frontendUrl: string;
}) {
  const { detail } = input;
  const project = givenName(input.project.name);
  const title = alerts.rules[detail.kind].title;
  const url = new URL(link(detail), input.frontendUrl);
  url.searchParams.set('project', input.project.id);
  return {
    subject: `${title}: ${project}`,
    text: [
      `${title} in ${project}.`,
      sentence(detail),
      `Open CiteLadder: ${url}`,
      'Change alert rules and recipients in Settings, Alerts.',
    ].join('\n\n'),
  };
}
