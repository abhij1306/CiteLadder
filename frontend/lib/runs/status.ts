/**
 * Run/execution status view-model helpers.
 *
 * Maps the backend audit + task statuses and citation classifications
 * onto the `Badge` value spaces, and answers "is this run still active?" so
 * the detail screen knows whether to keep polling. Pure functions — no
 * transport, no React — so they are trivially unit-testable.
 */
import type {
  Audit,
  AuditStatus,
  CitationClassification,
  ExecutionStatus,
} from '@citeladder/contracts';
import type { ClassificationValue, RunStatusValue, StatusTone } from '@/components/ui/status-mark';
import { ACTIVE_RUN_POLL_MS } from '@/lib/config/operational';
import { pollWhileActive, type JobStates } from '@/lib/jobs/poll';
import { formatDisplayDate } from '@/lib/format';
import { auditStatusSchema } from '@citeladder/contracts/audits';

export const AUDIT_STATES = {
  draft: { label: 'Draft', badge: 'draft', active: true },
  validating: { label: 'Validating', badge: 'queued', active: true },
  queued: { label: 'Queued', badge: 'queued', active: true },
  running: { label: 'Running', badge: 'running', active: true },
  analyzing: { label: 'Analyzing', badge: 'analyzing', active: true },
  reporting: { label: 'Reporting', badge: 'analyzing', active: true },
  completed: { label: 'Completed', badge: 'completed', active: false },
  partially_completed: { label: 'Partial', badge: 'partial', active: false },
  failed: { label: 'Failed', badge: 'failed', active: false },
  cancelled: { label: 'Cancelled', badge: 'cancelled', active: false },
} as const satisfies JobStates<AuditStatus, RunStatusValue>;

export const ACTIVE_AUDIT_STATUSES: readonly AuditStatus[] = auditStatusSchema.options.filter(
  (status) => AUDIT_STATES[status].active,
);

type StatusCounts = Readonly<Record<AuditStatus, number>>;

export function countedStatuses(counts: StatusCounts | undefined): AuditStatus[] {
  return counts ? auditStatusSchema.options.filter((status) => counts[status] > 0) : [];
}

export function statusCount(counts: StatusCounts, statuses: readonly AuditStatus[]): number {
  return statuses.reduce((sum, status) => sum + counts[status], 0);
}

export const pollAudits = (statuses: AuditStatus | readonly AuditStatus[] | undefined) =>
  pollWhileActive(AUDIT_STATES, ACTIVE_RUN_POLL_MS, statuses);

export const EXECUTION_STATES = {
  pending_reservation: { label: 'Pending Reservation', badge: 'info', active: true },
  queued: { label: 'Queued', badge: 'info', active: true },
  leased: { label: 'Leased', badge: 'info', active: true },
  running: { label: 'Running', badge: 'info', active: true },
  succeeded: { label: 'Completed', badge: 'positive', active: false },
  retry_wait: { label: 'Retry Wait', badge: 'warning', active: true },
  capacity_wait: { label: 'Capacity Wait', badge: 'warning', active: true },
  awaiting_provider_result: { label: 'Waiting for the provider', badge: 'info', active: true },
  submission_uncertain: { label: 'Reconciling', badge: 'warning', active: true },
  failed: { label: 'Failed', badge: 'negative', active: false },
  cancelled: { label: 'Cancelled', badge: 'negative', active: false },
} as const satisfies JobStates<ExecutionStatus, StatusTone>;

export function executionStatusLabel(status: ExecutionStatus, engine?: string): string {
  if (status === 'awaiting_provider_result' && engine) return `Waiting for ${engine}`;
  return EXECUTION_STATES[status].label;
}

const FAILURE_REASONS: Record<string, string> = {
  provider_connection_missing: 'No provider key is connected for this engine. Add one in Settings.',
  credential_unavailable_for_retrieval:
    'The provider key used for this answer was removed or changed. Reconnect it in Settings.',
  auth_failure: 'The provider rejected the key.',
  provider_account_unavailable:
    'The provider account is paused or out of funds, so this engine was stopped for the run. Try again later.',
  connection_changed: 'The provider key changed during the run. Run it again.',
  rate_limit: 'The provider kept rate-limiting requests. Try again later.',
  timeout: 'The provider did not answer in time. Try again later.',
  connection: 'The provider could not be reached. Try again later.',
  server_error: 'The provider had an error. Try again later.',
  parse_error: 'The provider sent a reply that could not be read. Try again.',
  client_error:
    'The provider refused the request. Check that the key may use this engine, then try again.',
  result_unsaved: 'The answer arrived but could not be saved. Run it again.',
  content_filter: "The engine's safety filter declined to answer this prompt.",
  truncated_before_answer:
    'The engine used its output allowance before writing an answer. Run it again.',
  empty_answer: 'The engine returned no answer text. Run it again.',
  answer_unfinished:
    'The engine reported that it failed, was cancelled or paused before finishing the answer. Run it again.',
  run_deadline_exceeded: 'The run reached its time limit before this answer finished.',
  poll_ceiling_exceeded: 'Google did not return a result within the polling limit.',
  submission_unreconciled: 'The provider result could not be matched to this answer.',
  keyword_too_long: 'The prompt is too long for this search surface. Shorten it.',
  no_ai_overview: 'Google showed no AI Overview for this prompt.',
  cancelled: 'The run was cancelled.',
};
const GENERIC_FAILURE = 'The answer could not be collected. Try running it again.';

export function executionFailureReason(errorCode: string, unknown = GENERIC_FAILURE): string {
  return FAILURE_REASONS[errorCode] ?? unknown;
}

const SCHEDULE_PAUSE_REASONS: Record<string, string> = {
  database_interrupted:
    'its runs could not be started for more than a day because of a problem on our side',
  execution_credentials_unavailable: 'no provider key is connected for its engines',
  manual_run_rate_exceeded: 'the daily run allowance was reached',
  probe_runs_exhausted: 'your plan has too few market probe answers left',
  probe_quote_changed: 'the probe now needs more answers than you confirmed',
  capability_not_granted: 'your plan does not include them',
  market_unsupported: 'none of its engines can measure its markets',
  probe_engines_unavailable: 'none of its engines can be asked now',
};

export function schedulePauseReason(lastError: string): string {
  return SCHEDULE_PAUSE_REASONS[lastError] ?? 'runs could not be started';
}

export function classificationBadgeValue(
  classification: CitationClassification,
): ClassificationValue {
  switch (classification) {
    case 'owned':
    case 'unintended':
      return 'owned';
    case 'competitor':
      return 'competitor';
    case 'third_party':
      return 'third-party';
    default:
      return classification satisfies never;
  }
}

const RUN_SCOPES: Record<Audit['audit_scope'], string> = {
  brand: 'Brand',
  commerce: 'Commerce',
  probe: 'Market',
  rank: 'Rank',
};

const RUN_NOUNS: Record<Audit['audit_scope'], string> = {
  brand: 'audit',
  commerce: 'audit',
  probe: 'probe',
  rank: 'check',
};

export function runKind(audit: Pick<Audit, 'audit_scope' | 'parent_audit_id'>): string {
  const scope = RUN_SCOPES[audit.audit_scope];
  const noun = RUN_NOUNS[audit.audit_scope];
  return audit.parent_audit_id ? `${scope} repair run` : `${scope} ${noun}`;
}

export function runTitle(
  audit: Pick<Audit, 'audit_scope' | 'parent_audit_id' | 'created_at'>,
  timeZone = 'UTC',
): string {
  return `${runKind(audit)} · ${formatDisplayDate(audit.created_at, timeZone)}`;
}
