import {
  ALERT_THRESHOLD_MAX,
  type AlertRuleKind,
  type AlertSettings,
  type AlertSettingsRequest,
} from '@citeladder/contracts/alerts';

export const ALERT_RULE_COPY = {
  visibility_drop: { label: 'Visibility dropped', unit: 'Points dropped' },
  share_of_voice_drop: { label: 'Share of voice dropped', unit: 'Points dropped' },
  new_competitor: { label: 'New competitor', unit: null },
  sentiment_shift: { label: 'Negative sentiment rose', unit: 'Points risen' },
  contradicted_fact: { label: 'Fact contradicted', unit: null },
  new_objection: { label: 'New objection', unit: null },
  crawler_errors: { label: 'AI crawler errors', unit: 'Error rate, %' },
  log_source_stalled: { label: 'Log source stalled', unit: null },
  run_failed: { label: 'Run, probe or Customer voice failed', unit: null },
  crawl_failed: { label: 'Crawl failed', unit: null },
} as const satisfies Record<AlertRuleKind, { label: string; unit: string | null }>;

export type AlertRuleDraft = { enabled: boolean; threshold: string };
export type AlertForm = {
  rules: ReadonlyMap<AlertRuleKind, AlertRuleDraft>;
  recipients: readonly string[];
  slack: boolean;
};

export function alertForm(settings: AlertSettings): AlertForm {
  return {
    rules: new Map(
      settings.rules.map((rule) => [
        rule.kind,
        { enabled: rule.enabled, threshold: rule.threshold === null ? '' : String(rule.threshold) },
      ]),
    ),
    recipients: settings.members
      .filter((member) => member.selected)
      .map((member) => member.user_id),
    slack: settings.slack.selected,
  };
}

export function ruleDraft(form: AlertForm, kind: AlertRuleKind): AlertRuleDraft {
  return form.rules.get(kind) ?? { enabled: false, threshold: '' };
}

function threshold(draft: AlertRuleDraft): number | null {
  const text = draft.threshold.trim();
  if (!/^\d+(\.\d+)?$/u.test(text)) return null;
  const value = Number(text);
  return value <= ALERT_THRESHOLD_MAX ? value : null;
}

export function invalidThresholds(settings: AlertSettings, form: AlertForm): AlertRuleKind[] {
  return settings.rules
    .filter(
      (rule) => rule.default_threshold !== null && threshold(ruleDraft(form, rule.kind)) === null,
    )
    .map((rule) => rule.kind);
}

export function alertRequest(settings: AlertSettings, form: AlertForm): AlertSettingsRequest {
  return {
    rules: settings.rules.map((rule) => ({
      kind: rule.kind,
      enabled: ruleDraft(form, rule.kind).enabled,
      threshold: rule.default_threshold === null ? null : threshold(ruleDraft(form, rule.kind)),
    })),
    recipient_user_ids: [...form.recipients],
    slack: form.slack,
  };
}
